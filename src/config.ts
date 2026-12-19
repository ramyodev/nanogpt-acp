import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type NanoGptEndpointMode = "all" | "subscription" | "paid";

export interface StoredNanoGptConfig {
  readonly apiKey?: string;
  readonly endpointMode?: NanoGptEndpointMode;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
  readonly pinnedModels?: ReadonlyArray<string>;
}

export interface ResolvedNanoGptConfig {
  readonly apiKey: string;
  readonly endpointMode: NanoGptEndpointMode;
  readonly baseUrl: string;
  readonly defaultModel?: string;
  readonly pinnedModels: ReadonlyArray<string>;
  readonly source: "env" | "file" | "none";
}

export interface ResolvedNanoGptEndpoints {
  readonly origin: string;
  readonly apiBaseUrl: string;
  readonly modelsUrl: string;
  readonly chatCompletionsUrl: string;
  readonly subscriptionUsageUrl: string;
  readonly balanceUrl: string;
}

const DEFAULT_ORIGIN = "https://nano-gpt.com";

export function isEndpointMode(value: unknown): value is NanoGptEndpointMode {
  return value === "all" || value === "subscription" || value === "paid";
}

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["NANOGPT_ACP_CONFIG_DIR"]?.trim();
  if (explicit) return path.resolve(explicit);
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  if (xdg) return path.join(xdg, "nanogpt-acp");
  return path.join(os.homedir(), ".config", "nanogpt-acp");
}

export function getConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(env), "config.json");
}

export function getSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(env), "sessions");
}

export async function readStoredConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<StoredNanoGptConfig> {
  const filePath = getConfigFilePath(env);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record["apiKey"] === "string" && record["apiKey"].trim().length > 0
        ? { apiKey: record["apiKey"].trim() }
        : {}),
      ...(isEndpointMode(record["endpointMode"]) ? { endpointMode: record["endpointMode"] } : {}),
      ...(typeof record["baseUrl"] === "string" && record["baseUrl"].trim().length > 0
        ? { baseUrl: record["baseUrl"].trim() }
        : {}),
      ...(typeof record["defaultModel"] === "string" && record["defaultModel"].trim().length > 0
        ? { defaultModel: record["defaultModel"].trim() }
        : {}),
      ...(Array.isArray(record["pinnedModels"])
        ? {
            pinnedModels: record["pinnedModels"]
              .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
              .map((v) => v.trim()),
          }
        : {}),
    };
  } catch {
    return {};
  }
}

export async function saveStoredConfig(
  config: StoredNanoGptConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const dir = getConfigDir(env);
  const filePath = getConfigFilePath(env);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const cleaned: Record<string, unknown> = {};
  if (config.apiKey?.trim()) cleaned["apiKey"] = config.apiKey.trim();
  if (config.endpointMode) cleaned["endpointMode"] = config.endpointMode;
  if (config.baseUrl?.trim()) cleaned["baseUrl"] = config.baseUrl.trim();
  if (config.defaultModel?.trim()) cleaned["defaultModel"] = config.defaultModel.trim();
  if (config.pinnedModels && config.pinnedModels.length > 0) {
    cleaned["pinnedModels"] = config.pinnedModels.map((m) => m.trim()).filter(Boolean);
  }
  await fs.writeFile(filePath, `${JSON.stringify(cleaned, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // Ignore on platforms that don't support POSIX chmod.
  }
  return filePath;
}

export async function clearStoredConfig(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const filePath = getConfigFilePath(env);
  try {
    await fs.unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveConfig(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly cliMode?: NanoGptEndpointMode;
  readonly cliBaseUrl?: string;
  readonly cliModel?: string;
  readonly cliPinnedModels?: ReadonlyArray<string>;
}): Promise<ResolvedNanoGptConfig> {
  const env = options?.env ?? process.env;
  const stored = await readStoredConfig(env);

  const envApiKey = (env["NANOGPT_API_KEY"] ?? env["NANO_GPT_API_KEY"] ?? "").trim();
  const storedApiKey = (stored.apiKey ?? "").trim();
  const apiKey = envApiKey || storedApiKey;
  const source: ResolvedNanoGptConfig["source"] = envApiKey
    ? "env"
    : storedApiKey
      ? "file"
      : "none";

  const envMode = env["NANOGPT_ENDPOINT_MODE"]?.trim();
  const endpointMode: NanoGptEndpointMode =
    options?.cliMode ??
    (isEndpointMode(envMode) ? envMode : undefined) ??
    stored.endpointMode ??
    "all";

  const baseUrl =
    options?.cliBaseUrl?.trim() || env["NANOGPT_BASE_URL"]?.trim() || stored.baseUrl?.trim() || "";

  const defaultModel =
    options?.cliModel?.trim() ||
    env["NANOGPT_DEFAULT_MODEL"]?.trim() ||
    stored.defaultModel?.trim() ||
    undefined;

  const envPinned = (env["NANOGPT_PINNED_MODELS"] ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const pinnedModels = [
    ...new Set([
      ...(options?.cliPinnedModels ?? []),
      ...envPinned,
      ...(stored.pinnedModels ?? []),
    ]),
  ];

  return {
    apiKey,
    endpointMode,
    baseUrl,
    ...(defaultModel ? { defaultModel } : {}),
    pinnedModels,
    source,
  };
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

function endpointPathForMode(mode: NanoGptEndpointMode): string {
  switch (mode) {
    case "subscription":
      return "/api/subscription/v1";
    case "paid":
      return "/api/paid/v1";
    case "all":
    default:
      return "/api/v1";
  }
}

export function resolveEndpoints(input: {
  readonly endpointMode: NanoGptEndpointMode;
  readonly baseUrl?: string;
}): ResolvedNanoGptEndpoints {
  const trimmedBase = stripTrailingSlashes(input.baseUrl?.trim() ?? "");
  let origin = DEFAULT_ORIGIN;
  let apiBaseUrl: string;

  if (trimmedBase.length === 0) {
    apiBaseUrl = `${DEFAULT_ORIGIN}${endpointPathForMode(input.endpointMode)}`;
  } else {
    origin = normalizeOrigin(trimmedBase);
    const hasExplicitApiPath = /\/api(?:\/(?:subscription|paid))?\/v1$/i.test(trimmedBase);
    apiBaseUrl = hasExplicitApiPath
      ? trimmedBase
      : `${trimmedBase}${endpointPathForMode(input.endpointMode)}`;
  }

  return {
    origin,
    apiBaseUrl,
    modelsUrl: `${apiBaseUrl}/models?detailed=true`,
    chatCompletionsUrl: `${apiBaseUrl}/chat/completions`,
    subscriptionUsageUrl: `${origin}/api/subscription/v1/usage`,
    balanceUrl: `${origin}/api/check-balance`,
  };
}
