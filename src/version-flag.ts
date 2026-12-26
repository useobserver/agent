// `observer-agent --version`: print the version and exit.
//
// index.ts imports this module first, and it acts on import. Modules are
// evaluated in import order, so the flag is answered before the agent opens its
// queue file, asks for AGENT_KEY or listens on a port.

import pkg from "../package.json" with { type: "json" };
import { getBuildInfo } from "./build-info.ts";

export function versionLine(): string {
  const { channel, commit } = getBuildInfo();
  const build = `${channel} build${commit ? `, commit ${commit.slice(0, 7)}` : ""}`;
  return `observer-agent ${(pkg as { version: string }).version} (${build})`;
}

if (process.argv[2] === "--version" || process.argv[2] === "-v") {
  console.log(versionLine());
  process.exit(0);
}
