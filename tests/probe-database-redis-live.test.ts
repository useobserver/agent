import { afterAll, describe, expect, it } from "bun:test";
import { resetRedisClientCacheForTests, runQuery } from "../src/sources/database/redis.ts";

// Minimal RESP2 server: DBSIZE answers 3, INFO a loaded-complete banner, the
// rest +OK.
const server = Bun.listen<undefined>({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket, data) {
      const text = Buffer.from(data).toString("utf8");
      for (const m of text.matchAll(/\$\d+\r\n([A-Za-z]+)\r\n/g)) {
        const cmd = m[1]!.toUpperCase();
        if (cmd === "DBSIZE") socket.write(":3\r\n");
        else if (cmd === "INFO") socket.write("$29\r\nredis_version:7.0.0\r\nloading:0\r\n".replace("$29", "$30"));
        else if (cmd === "CLIENT" || cmd === "HELLO") socket.write("+OK\r\n");
      }
    },
  },
});

afterAll(() => {
  resetRedisClientCacheForTests();
  server.stop(true);
});

describe("redis first command on a new client", () => {
  it("connects first instead of failing as db_error", async () => {
    const r = await runQuery(`redis://127.0.0.1:${server.port}`, "DBSIZE", 2000);
    expect(r).toMatchObject({ ok: true, value: 3 });
  });
  it("reports a closed port as db_connection_failed", async () => {
    const r = await runQuery("redis://127.0.0.1:1", "DBSIZE", 1000);
    expect(r).toEqual({ ok: false, reason: "db_connection_failed" });
  });
});
