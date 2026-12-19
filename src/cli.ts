#!/usr/bin/env node
import * as readline from "node:readline/promises";

import { AGENT_VERSION, NanoGptAcpServer } from "./acp.js";
import { fetchBalance, fetchModels, fetchSubscriptionUsage } from "./api.js";
import {
  clearStoredConfig,
  getConfigFilePath,
  isEndpointMode,
  resolveConfig,
  resolveEndpoints,
  saveStoredConfig,
  type NanoGptEndpointMode,
} from "./config.js";

function printHelp(): void {
  process.stderr.write(
    [
      `nanogpt-acp v${AGENT_VERSION} — ACP coding agent for NanoGPT (https://nano-gpt.com)`,
      "",
      "Usage:",
      "  nanogpt-acp [serve] [--mode all|subscription|paid] [--base-url <url>] [--model <id>] [--pin <id>]",
      "  nanogpt-acp login      Interactive setup for API key & catalog mode",
      "  nanogpt-acp logout     Remove saved credentials",
      "  nanogpt-acp status     Check credentials, model count, balance, and subscription quota",
      "  nanogpt-acp --version  Show version",
      "",
      "Environment variables:",
      "  NANOGPT_API_KEY        API key from https://nano-gpt.com/api",
      "  NANOGPT_ENDPOINT_MODE  all | subscription | paid (default: all)",
      "  NANOGPT_BASE_URL       Optional custom origin or API base URL",
      "  NANOGPT_DEFAULT_MODEL  Optional default model ID",
      "  NANOGPT_PINNED_MODELS  Comma-separated model IDs to pin at the top of the picker",
      "",
    ].join("\n"),
  );
}

function parseFlags(args: ReadonlyArray<string>): {
  readonly command: string;
  readonly mode?: NanoGptEndpointMode;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly pinnedModels: ReadonlyArray<string>;
  readonly help: boolean;
  readonly version: boolean;
} {
  let command = "serve";
  let mode: NanoGptEndpointMode | undefined;
  let baseUrl: string | undefined;
  let model: string | undefined;
  const pinnedModels: Array<string> = [];
  let help = false;
  let version = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--mode" && args[i + 1]) {
      const candidate = args[++i]!.trim();
      if (!isEndpointMode(candidate)) {
        throw new Error(`Invalid --mode "${candidate}". Expected: all, subscription, or paid.`);
      }
      mode = candidate;
    } else if (arg === "--base-url" && args[i + 1]) {
      baseUrl = args[++i]!.trim();
    } else if (arg === "--model" && args[i + 1]) {
      model = args[++i]!.trim();
    } else if (arg === "--pin" && args[i + 1]) {
      pinnedModels.push(args[++i]!.trim());
    } else if (!arg.startsWith("-") && command === "serve") {
      command = arg;
    }
  }

  return { command, mode, baseUrl, model, pinnedModels, help, version };
}

async function runLogin(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write("\nNanoGPT ACP Setup\n");
    process.stdout.write("Get your API key at: https://nano-gpt.com/api\n\n");

    const apiKey = (await rl.question("NanoGPT API key: ")).trim();
    if (!apiKey) {
      process.stderr.write("No API key entered. Aborting.\n");
      process.exitCode = 1;
      return;
    }

    const modeAnswer = (
      await rl.question("Model catalog [all / subscription / paid] (default: all): ")
    )
      .trim()
      .toLowerCase();
    const endpointMode: NanoGptEndpointMode = isEndpointMode(modeAnswer) ? modeAnswer : "all";

    process.stdout.write("\nValidating API key against NanoGPT...\n");
    const endpoints = resolveEndpoints({ endpointMode });
    const [models, balance, usage] = await Promise.all([
      fetchModels({ endpoints, apiKey }),
      fetchBalance({ endpoints, apiKey }),
      fetchSubscriptionUsage({ endpoints, apiKey }).catch(() => undefined),
    ]);

    const filePath = await saveStoredConfig({ apiKey, endpointMode });
    const usd =
      balance?.usd_balance !== undefined && balance.usd_balance !== null
        ? `$${Number(balance.usd_balance).toFixed(4)}`
        : "n/a";
    process.stdout.write(`\nSaved credentials to ${filePath}\n`);
    process.stdout.write(
      `Connected! Catalog "${endpointMode}": ${models.length} models · Balance: ${usd} · Subscription: ${usage?.active ? "active" : "inactive"}\n`,
    );
  } finally {
    rl.close();
  }
}

async function runLogout(): Promise<void> {
  const removed = await clearStoredConfig();
  if (removed) {
    process.stdout.write(`Removed saved credentials at ${getConfigFilePath()}\n`);
  } else {
    process.stdout.write("No saved credentials found.\n");
  }
}

async function runStatus(flags: {
  readonly mode?: NanoGptEndpointMode;
  readonly baseUrl?: string;
}): Promise<void> {
  const config = await resolveConfig({
    cliMode: flags.mode,
    cliBaseUrl: flags.baseUrl,
  });
  const endpoints = resolveEndpoints({
    endpointMode: config.endpointMode,
    baseUrl: config.baseUrl,
  });

  process.stdout.write(`nanogpt-acp v${AGENT_VERSION}\n`);
  process.stdout.write(`Config file:   ${getConfigFilePath()}\n`);
  process.stdout.write(`Auth source:   ${config.source}\n`);
  process.stdout.write(`Catalog mode:  ${config.endpointMode}\n`);
  process.stdout.write(`API endpoint:  ${endpoints.apiBaseUrl}\n`);

  const models = await fetchModels({ endpoints, apiKey: config.apiKey });
  process.stdout.write(`Models:        ${models.length}\n`);

  if (!config.apiKey) {
    process.stdout.write("Status:        Not signed in (run `nanogpt-acp login` or set NANOGPT_API_KEY)\n");
    return;
  }

  const [balance, usage] = await Promise.all([
    fetchBalance({ endpoints, apiKey: config.apiKey }).catch(() => undefined),
    fetchSubscriptionUsage({ endpoints, apiKey: config.apiKey }).catch(() => undefined),
  ]);
  if (balance?.usd_balance !== undefined && balance.usd_balance !== null) {
    process.stdout.write(`USD balance:   $${Number(balance.usd_balance).toFixed(4)}\n`);
  }
  process.stdout.write(`Subscription:  ${usage?.active ? "active" : "inactive"}\n`);
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }
  if (flags.version) {
    process.stdout.write(`${AGENT_VERSION}\n`);
    return;
  }

  switch (flags.command) {
    case "login":
      await runLogin();
      return;
    case "logout":
      await runLogout();
      return;
    case "status":
      await runStatus(flags);
      return;
    case "serve": {
      const server = new NanoGptAcpServer({
        cliMode: flags.mode,
        cliBaseUrl: flags.baseUrl,
        cliModel: flags.model,
        cliPinnedModels: flags.pinnedModels,
      });
      await server.run();
      return;
    }
    default:
      process.stderr.write(`Unknown command: ${flags.command}\n\n`);
      printHelp();
      process.exitCode = 1;
  }
}

void main().catch((err: unknown) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
