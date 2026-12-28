// `observer-agent --version` and `--help`: print the answer and exit.
//
// index.ts imports this module first, and it acts on import. Modules are
// evaluated in import order, so the flags are answered before the agent opens its
// queue file, asks for AGENT_KEY or listens on a port.

import pkg from "../package.json" with { type: "json" };
import { getBuildInfo } from "./build-info.ts";

export function versionLine(): string {
  const { channel, commit } = getBuildInfo();
  const build = `${channel} build${commit ? `, commit ${commit.slice(0, 7)}` : ""}`;
  return `observer-agent ${(pkg as { version: string }).version} (${build})`;
}

const HELP = `${versionLine()}

Runs your checks on this machine and sends the results to Observer.
It has no commands: it starts, runs until you stop it, and takes its
settings from environment variables.

  AGENT_KEY              The agent's key, from Agents in Observer. Needed.
  PROMETHEUS_SERVER_URL  Address of your Prometheus, for Prometheus checks.
  BUFFER_PATH            File for results that could not be sent yet.
  HTTPS_PROXY            Proxy on the way to Observer.

  AGENT_KEY=obs_live_... observer-agent

While it runs, http://127.0.0.1:10101 shows whether it works.

  --version, -v          Print the version.
  --help, -h             Print this text.

Every setting: https://docs.use.observer/agent/reference/environment-variables`;

const FLAGS: Record<string, string> = { "--version": versionLine(), "-v": versionLine(), "--help": HELP, "-h": HELP };
const answer = FLAGS[process.argv[2] ?? ""];
if (answer) {
  console.log(answer);
  process.exit(0);
}
