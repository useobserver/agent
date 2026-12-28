// The last list of checks the cloud sent, kept next to the unsent results. An
// agent that starts while Observer can't be reached goes on with it, so a
// restart during an outage leaves no gap in the measurements.
//
// It is only used when the first fetch fails for a passing reason. With a
// connection the agent waits for the current list: starting from an old one
// could measure a changed check by its old rules first.

import { createHash } from "node:crypto";
import type { CloudError } from "./cloud-link.ts";
import { failureOf } from "./retry.ts";
import type { BufferAccess, MetricDefinition } from "./types.ts";

const NAME = "definitions";

export interface LastDefinitions {
  save(definitions: MetricDefinition[]): void;
  /** The kept list for a start whose first fetch failed with `error`; null when it may not be used, or there is none. */
  after(error: unknown): MetricDefinition[] | null;
}

export function createLastDefinitions(opts: { buffer: Pick<BufferAccess, "keep" | "kept">; cloudUrl: string; agentKey: string }): LastDefinitions {
  // The file can outlive a change of key or server: another agent's list is not ours.
  const owner = createHash("sha256").update(`${opts.cloudUrl}\n${opts.agentKey}`).digest("hex");
  let refused = false;
  return {
    save(definitions) {
      opts.buffer.keep(NAME, JSON.stringify({ owner, definitions }));
    },
    after(error) {
      // Observer answered that this key may not have the list. A login page or a
      // proxy in between answers 401 and 403 too: that says nothing about the key.
      const { status } = failureOf(error);
      const foreign = (error as CloudError | undefined)?.foreign === true;
      if ((status === 401 || status === 403) && !foreign) refused = true;
      if (refused) return null;
      const text = opts.buffer.kept(NAME);
      if (!text) return null;
      try {
        const kept = JSON.parse(text) as { owner?: unknown; definitions?: unknown };
        return kept.owner === owner && Array.isArray(kept.definitions) && kept.definitions.length > 0
          ? (kept.definitions as MetricDefinition[])
          : null;
      } catch {
        return null;
      }
    },
  };
}
