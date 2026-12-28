// Readings are dated by this host's clock. The cloud refuses ones dated more
// than two minutes ahead, and ones from a clock that is behind arrive already
// old, so a wrong clock is worth a line in the log.

/** Off by less than this is not worth a word: the Date header has whole seconds, and the trip takes time. */
const OFF_S = 90;
const RIGHT_S = 60;

/** Seconds this host is ahead of the cloud (below 0 behind), from a response's Date header. */
export function clockOffsetS(dateHeader: string | null, nowMs: number): number | null {
  const cloud = Date.parse(dateHeader ?? "");
  return Number.isFinite(cloud) ? Math.round((nowMs - cloud) / 1000) : null;
}

const spell = (s: number): string => {
  const n = Math.abs(s);
  if (n < 120) return `${n} seconds`;
  return n < 7200 ? `${Math.round(n / 60)} minutes` : `${Math.round(n / 3600)} hours`;
};

/** Says it once when the clock is off, again when that changes by a minute or more, and when it is right again. */
export function createClockWatch(log: (level: string, message: string) => void) {
  let said: number | null = null;
  return (dateHeader: string | null, nowMs: number = Date.now()): void => {
    const off = clockOffsetS(dateHeader, nowMs);
    if (off === null) return;
    if (Math.abs(off) < (said === null ? OFF_S : RIGHT_S)) {
      if (said !== null) log("INFO", "This host's clock is right again.");
      said = null;
      return;
    }
    if (said !== null && Math.abs(off - said) < 60) return;
    said = off;
    log(
      "WARN",
      `This host's clock is ${spell(off)} ${off > 0 ? "ahead of" : "behind"} Observer's. ` +
        (off > 120
          ? "Observer refuses readings dated more than two minutes ahead. "
          : "Its readings carry the wrong time. ") +
        "Set the time, best with a time service such as NTP.",
    );
  };
}
