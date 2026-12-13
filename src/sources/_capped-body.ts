// Bounded response-body reads for sources whose target the cloud config
// chooses. A time limit alone does not stop a fast server from making the
// agent buffer gigabytes.

/** Largest response body a source reads, the same cap as the http source. */
export const SOURCE_BODY_MAX_BYTES = 10 * 1024 * 1024;

/** Reason code shared with the http source (the console already renders it). */
export const BODY_TOO_LARGE_REASON = "json_body_too_large";

export class BodyTooLargeError extends Error {
  constructor() {
    super("response body too large");
    this.name = "BodyTooLargeError";
  }
}

/** Read the body as text, stopping (and cancelling the stream) past `maxBytes`. */
export async function readCappedText(res: Response, maxBytes: number = SOURCE_BODY_MAX_BYTES): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new BodyTooLargeError();
  }
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new BodyTooLargeError();
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

/** Like `res.json()` with the size cap. A bad JSON body throws a SyntaxError as before. */
export async function readCappedJson(res: Response, maxBytes: number = SOURCE_BODY_MAX_BYTES): Promise<unknown> {
  return JSON.parse(await readCappedText(res, maxBytes));
}
