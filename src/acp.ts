import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import {
  completeChat,
  fetchBalance,
  fetchModels,
  fetchSubscriptionUsage,
  NanoGptApiError,
  streamChatCompletion,
  type NanoGptCatalogModel,
  type NanoGptChatMessage,
  type NanoGptChatUsage,
  type NanoGptContentPart,
  type NanoGptToolCallPayload,
} from "./api.js";
import {
  isEndpointMode,
  resolveConfig,
  resolveEndpoints,
  type NanoGptEndpointMode,
  type ResolvedNanoGptConfig,
} from "./config.js";
import { connectMcpServers, type AcpMcpServerConfig, type McpBridge } from "./mcp.js";
import {
  buildSessionConfigOptions,
  CONFIG_ID_CATALOG_MODE,
  CONFIG_ID_MODEL,
  CONFIG_ID_REASONING,
  CONFIG_ID_SERVICE_TIER,
  CONFIG_ID_WEB_SEARCH,
  estimateCostUsd,
  extractReasoningEfforts,
  modelSupportsTools,
  modelSupportsVision,
  pickDefaultModelId,
  resolveRequestModel,
  sortCatalogModels,
  toAcpModelInfo,
  type NanoGptWebSearchMode,
} from "./models.js";
import {
  deleteSessionFile,
  listStoredSessions,
  loadSession,
  saveSession,
  type PersistedSession,
} from "./sessions.js";
import {
  BUILTIN_TOOL_NAMES,
  BUILTIN_TOOLS,
  executeBuiltinTool,
  toolKindForName,
  toolTitleForCall,
  type PermissionDecision,
  type ToolApprovalState,
  type ToolPermissionRequest,
} from "./tools.js";

export const AGENT_VERSION = "0.1.0";
const MAX_TOOL_STEPS = 40;
const CATALOG_CACHE_TTL_MS = 60_000;

export interface AcpServerOptions {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliMode?: NanoGptEndpointMode;
  readonly cliBaseUrl?: string;
  readonly cliModel?: string;
  readonly cliPinnedModels?: ReadonlyArray<string>;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

interface ActiveSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: ReadonlyArray<string>;
  readonly createdAt: string;
  updatedAt: string;
  title: string | null;
  modelId: string;
  endpointMode: NanoGptEndpointMode;
  reasoningEffort?: string;
  webSearch: NanoGptWebSearchMode;
  serviceTier?: string;
  messages: Array<NanoGptChatMessage>;
  mcpBridge: McpBridge;
  approvalState: ToolApprovalState;
  cumulativeCostUsd: number;
  activeAbort?: AbortController;
}

interface CatalogCacheEntry {
  readonly models: ReadonlyArray<NanoGptCatalogModel>;
  readonly fetchedAt: number;
}

class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function buildSystemPrompt(cwd: string, supportsTools: boolean, hasMcpTools: boolean): string {
  const toolGuidance = supportsTools
    ? `You have direct access to workspace tools (read_file, write_file, edit_file, list_dir, glob, grep, run_command${hasMcpTools ? ", plus connected MCP tools" : ""}). Inspect files before editing them, make minimal focused edits, and verify your changes when appropriate.`
    : "This model does not support tool calling; answer directly and concisely from the conversation context.";
  return [
    "You are a skilled coding assistant running inside an ACP client via NanoGPT.",
    `Current working directory: ${cwd}`,
    toolGuidance,
    "Be concise, accurate, and avoid fabricating file paths or command outputs.",
  ].join("\n");
}

function formatResetTime(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const date =
    typeof raw === "number"
      ? new Date(raw > 1_000_000_000_000 ? raw : raw * 1000)
      : new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  return ` (resets ${date.toISOString()})`;
}

function formatUsageWindow(
  label: string,
  win:
    | {
        readonly used?: number | null;
        readonly limit?: number | null;
        readonly remaining?: number | null;
        readonly percentUsed?: number | null;
        readonly resetAt?: string | number | null;
      }
    | null
    | undefined,
): string | undefined {
  if (!win) return undefined;
  const pct =
    typeof win.percentUsed === "number"
      ? win.percentUsed > 0 && win.percentUsed <= 1 && (win.used ?? 0) > 0
        ? Math.round(win.percentUsed * 1000) / 10
        : Math.round(win.percentUsed * 10) / 10
      : typeof win.used === "number" && typeof win.limit === "number" && win.limit > 0
        ? Math.round((win.used / win.limit) * 1000) / 10
        : undefined;
  const counts =
    typeof win.used === "number" && typeof win.limit === "number"
      ? `${win.used.toLocaleString()} / ${win.limit.toLocaleString()}`
      : undefined;
  const parts = [pct !== undefined ? `${pct}% used` : undefined, counts].filter(Boolean);
  if (parts.length === 0) return undefined;
  return `- **${label}**: ${parts.join(" · ")}${formatResetTime(win.resetAt)}`;
}

const AVAILABLE_COMMANDS = [
  {
    name: "usage",
    description: "Show your NanoGPT subscription quotas and USD/Nano account balance.",
  },
  {
    name: "models",
    description: "Search or list models in the active NanoGPT catalog.",
    input: { hint: "optional search filter, e.g. claude or deepseek" },
  },
  {
    name: "compact",
    description: "Summarize earlier conversation history to free up context window.",
  },
];

export class NanoGptAcpServer {
  private readonly stdin: Readable;
  private readonly stdout: Writable;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cliMode?: NanoGptEndpointMode;
  private readonly cliBaseUrl?: string;
  private readonly cliModel?: string;
  private readonly cliPinnedModels?: ReadonlyArray<string>;

  private readonly sessions = new Map<string, ActiveSession>();
  private readonly catalogCache = new Map<string, CatalogCacheEntry>();
  private readonly pendingClientRequests = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
  >();
  private nextClientRequestId = 1;

  constructor(options?: AcpServerOptions) {
    this.stdin = options?.stdin ?? process.stdin;
    this.stdout = options?.stdout ?? process.stdout;
    this.env = options?.env ?? process.env;
    this.cliMode = options?.cliMode;
    this.cliBaseUrl = options?.cliBaseUrl;
    this.cliModel = options?.cliModel;
    this.cliPinnedModels = options?.cliPinnedModels;
  }

  private writeLine(message: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeLine({ jsonrpc: "2.0", method, params });
  }

  private sendSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.sendNotification("session/update", { sessionId, update });
  }

  private sendClientRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextClientRequestId++;
    return new Promise((resolve, reject) => {
      this.pendingClientRequests.set(id, { resolve, reject });
      this.writeLine({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async requestClientPermission(
    sessionId: string,
    req: ToolPermissionRequest,
  ): Promise<PermissionDecision> {
    try {
      const response = await this.sendClientRequest("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: req.toolCallId,
          title: req.title,
          kind: req.kind,
          status: "pending",
          rawInput: req.rawInput,
          ...(req.locations ? { locations: req.locations } : {}),
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      });
      if (!isRecord(response) || !isRecord(response["outcome"])) return "reject_once";
      const outcome = response["outcome"];
      if (outcome["outcome"] === "cancelled") return "cancelled";
      if (outcome["outcome"] === "selected") {
        const opt = outcome["optionId"];
        if (
          opt === "allow_once" ||
          opt === "allow_always" ||
          opt === "reject_once" ||
          opt === "reject_always"
        ) {
          return opt;
        }
      }
      return "reject_once";
    } catch {
      return "reject_once";
    }
  }

  private async getConfig(): Promise<ResolvedNanoGptConfig> {
    return resolveConfig({
      env: this.env,
      cliMode: this.cliMode,
      cliBaseUrl: this.cliBaseUrl,
      cliModel: this.cliModel,
      cliPinnedModels: this.cliPinnedModels,
    });
  }

  private async getCatalog(
    config: ResolvedNanoGptConfig,
    endpointMode: NanoGptEndpointMode,
    forceRefresh = false,
  ): Promise<ReadonlyArray<NanoGptCatalogModel>> {
    const endpoints = resolveEndpoints({ endpointMode, baseUrl: config.baseUrl });
    const cacheKey = `${endpoints.modelsUrl}`;
    const cached = this.catalogCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < CATALOG_CACHE_TTL_MS) {
      return cached.models;
    }
    const rawModels = await fetchModels({ endpoints, apiKey: config.apiKey });
    const models = sortCatalogModels(rawModels, {
      pinnedModels: config.pinnedModels,
      defaultModel: config.defaultModel,
    });
    this.catalogCache.set(cacheKey, { models, fetchedAt: Date.now() });
    return models;
  }

  private sessionSetupPayload(
    session: ActiveSession,
    models: ReadonlyArray<NanoGptCatalogModel>,
  ): Record<string, unknown> {
    const configOptions = buildSessionConfigOptions({
      models,
      currentModelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      webSearch: session.webSearch,
      serviceTier: session.serviceTier,
      endpointMode: session.endpointMode,
    });
    return {
      configOptions,
      models: {
        currentModelId: session.modelId,
        availableModels: models.map(toAcpModelInfo),
      },
    };
  }

  private async persistSession(session: ActiveSession): Promise<void> {
    const snapshot: PersistedSession = {
      sessionId: session.sessionId,
      cwd: session.cwd,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      modelId: session.modelId,
      endpointMode: session.endpointMode,
      ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
      webSearch: session.webSearch,
      ...(session.serviceTier ? { serviceTier: session.serviceTier } : {}),
      messages: session.messages,
    };
    await saveSession(snapshot, this.env).catch(() => undefined);
  }

  private async handleInitialize(): Promise<Record<string, unknown>> {
    return {
      protocolVersion: 1,
      agentInfo: {
        name: "nanogpt-acp",
        title: "NanoGPT",
        version: AGENT_VERSION,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: true,
          sse: false,
        },
        sessionCapabilities: {
          list: {},
          fork: {},
          delete: {},
        },
      },
      authMethods: [
        {
          id: "nanogpt-login",
          type: "terminal",
          name: "Sign in with NanoGPT API key",
          description:
            "Save your NanoGPT API key from nano-gpt.com/api (or set NANOGPT_API_KEY in Environment settings).",
          args: ["login"],
        },
      ],
    };
  }

  private async handleAuthenticate(): Promise<Record<string, unknown>> {
    const config = await this.getConfig();
    if (!config.apiKey) {
      throw new JsonRpcError(
        -32000,
        "No NanoGPT API key configured. Run `nanogpt-acp login` or set NANOGPT_API_KEY in Environment settings.",
      );
    }
    return {};
  }

  private async handleSessionNew(params: unknown): Promise<Record<string, unknown>> {
    const config = await this.getConfig();
    if (!config.apiKey) {
      throw new JsonRpcError(
        -32000,
        "Authentication required: click Sign in to run `nanogpt-acp login` or set NANOGPT_API_KEY in Environment settings.",
      );
    }
    const rec = isRecord(params) ? params : {};
    const cwd = typeof rec["cwd"] === "string" && rec["cwd"].trim() ? rec["cwd"].trim() : process.cwd();
    const additionalDirectories = Array.isArray(rec["additionalDirectories"])
      ? rec["additionalDirectories"].filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : [];
    const mcpServers = Array.isArray(rec["mcpServers"])
      ? (rec["mcpServers"] as ReadonlyArray<AcpMcpServerConfig>)
      : [];

    const models = await this.getCatalog(config, config.endpointMode);
    const modelId = pickDefaultModelId(models, config.defaultModel);
    const activeModel = models.find((m) => m.id === modelId);
    const { defaultEffort } = extractReasoningEfforts(activeModel);
    const mcpBridge = await connectMcpServers(mcpServers);

    const sessionId = `ng_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const session: ActiveSession = {
      sessionId,
      cwd,
      additionalDirectories,
      createdAt: now,
      updatedAt: now,
      title: null,
      modelId,
      endpointMode: config.endpointMode,
      ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
      webSearch: "off",
      messages: [],
      mcpBridge,
      approvalState: { alwaysAllowEdits: false, alwaysAllowCommands: false },
      cumulativeCostUsd: 0,
    };
    this.sessions.set(sessionId, session);
    await this.persistSession(session);

    queueMicrotask(() => {
      this.sendSessionUpdate(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: AVAILABLE_COMMANDS,
      });
    });

    return {
      sessionId,
      ...this.sessionSetupPayload(session, models),
    };
  }

  private async handleSessionLoad(params: unknown): Promise<Record<string, unknown>> {
    const config = await this.getConfig();
    if (!config.apiKey) {
      throw new JsonRpcError(-32000, "Authentication required: set NANOGPT_API_KEY or sign in.");
    }
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    if (!sessionId) throw new JsonRpcError(-32602, "Missing sessionId");

    const stored = await loadSession(sessionId, this.env);
    if (!stored) throw new JsonRpcError(-32002, `Session not found: ${sessionId}`);

    const cwd = typeof rec["cwd"] === "string" && rec["cwd"].trim() ? rec["cwd"].trim() : stored.cwd;
    const mcpServers = Array.isArray(rec["mcpServers"])
      ? (rec["mcpServers"] as ReadonlyArray<AcpMcpServerConfig>)
      : [];
    const models = await this.getCatalog(config, stored.endpointMode);
    const mcpBridge = await connectMcpServers(mcpServers);

    const session: ActiveSession = {
      sessionId: stored.sessionId,
      cwd,
      additionalDirectories: [],
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      title: stored.title,
      modelId: stored.modelId,
      endpointMode: stored.endpointMode,
      ...(stored.reasoningEffort ? { reasoningEffort: stored.reasoningEffort } : {}),
      webSearch: stored.webSearch,
      ...(stored.serviceTier ? { serviceTier: stored.serviceTier } : {}),
      messages: [...stored.messages],
      mcpBridge,
      approvalState: { alwaysAllowEdits: false, alwaysAllowCommands: false },
      cumulativeCostUsd: 0,
    };
    this.sessions.set(sessionId, session);

    // Replay visible user & assistant messages per ACP session/load spec.
    for (const msg of session.messages) {
      if (msg.role === "user") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : msg.content
                .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        if (text) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
          });
        }
      } else if (msg.role === "assistant") {
        if (msg.reasoning_content) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: msg.reasoning_content },
          });
        }
        if (msg.content) {
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: msg.content },
          });
        }
      }
    }

    queueMicrotask(() => {
      this.sendSessionUpdate(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: AVAILABLE_COMMANDS,
      });
    });

    return this.sessionSetupPayload(session, models);
  }

  private async handleSessionFork(params: unknown): Promise<Record<string, unknown>> {
    const config = await this.getConfig();
    if (!config.apiKey) throw new JsonRpcError(-32000, "Authentication required.");
    const rec = isRecord(params) ? params : {};
    const sourceId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const existing = this.sessions.get(sourceId) ?? (await loadSession(sourceId, this.env));
    if (!existing) throw new JsonRpcError(-32002, `Session not found: ${sourceId}`);

    const cwd = typeof rec["cwd"] === "string" && rec["cwd"].trim() ? rec["cwd"].trim() : existing.cwd;
    const mcpServers = Array.isArray(rec["mcpServers"])
      ? (rec["mcpServers"] as ReadonlyArray<AcpMcpServerConfig>)
      : [];
    const models = await this.getCatalog(config, existing.endpointMode);
    const mcpBridge = await connectMcpServers(mcpServers);

    const newSessionId = `ng_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const forked: ActiveSession = {
      sessionId: newSessionId,
      cwd,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      title: existing.title ? `${existing.title} (fork)` : null,
      modelId: existing.modelId,
      endpointMode: existing.endpointMode,
      ...(existing.reasoningEffort ? { reasoningEffort: existing.reasoningEffort } : {}),
      webSearch: existing.webSearch,
      ...(existing.serviceTier ? { serviceTier: existing.serviceTier } : {}),
      messages: [...existing.messages],
      mcpBridge,
      approvalState: { alwaysAllowEdits: false, alwaysAllowCommands: false },
      cumulativeCostUsd: 0,
    };
    this.sessions.set(newSessionId, forked);
    await this.persistSession(forked);

    return {
      sessionId: newSessionId,
      ...this.sessionSetupPayload(forked, models),
    };
  }

  private async handleSessionList(params: unknown): Promise<Record<string, unknown>> {
    const rec = isRecord(params) ? params : {};
    const cwdFilter = typeof rec["cwd"] === "string" ? rec["cwd"] : null;
    const stored = await listStoredSessions(cwdFilter, this.env);
    return {
      sessions: stored.slice(0, 50).map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title,
        updatedAt: s.updatedAt,
      })),
    };
  }

  private async handleSessionDelete(params: unknown): Promise<Record<string, unknown>> {
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const active = this.sessions.get(sessionId);
    if (active) {
      active.activeAbort?.abort();
      await active.mcpBridge.close().catch(() => undefined);
      this.sessions.delete(sessionId);
    }
    if (sessionId) await deleteSessionFile(sessionId, this.env);
    return {};
  }

  private async handleSetConfigOption(params: unknown): Promise<Record<string, unknown>> {
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const configId = typeof rec["configId"] === "string" ? rec["configId"].trim() : "";
    const value = typeof rec["value"] === "string" ? rec["value"].trim() : "";
    const session = this.sessions.get(sessionId);
    if (!session) throw new JsonRpcError(-32002, `Session not found: ${sessionId}`);

    const config = await this.getConfig();
    let models = await this.getCatalog(config, session.endpointMode);

    if (configId === CONFIG_ID_MODEL && value) {
      session.modelId = value;
      const nextModel = models.find((m) => m.id === value);
      const { efforts, defaultEffort } = extractReasoningEfforts(nextModel);
      if (efforts.length === 0) {
        session.reasoningEffort = undefined;
      } else if (!session.reasoningEffort || !efforts.some((e) => e.value === session.reasoningEffort)) {
        session.reasoningEffort = defaultEffort;
      }
      session.serviceTier = undefined;
    } else if (configId === CONFIG_ID_REASONING && value) {
      session.reasoningEffort = value;
    } else if (configId === CONFIG_ID_WEB_SEARCH && (value === "off" || value === "online" || value === "deep")) {
      session.webSearch = value;
    } else if (configId === CONFIG_ID_SERVICE_TIER && value) {
      session.serviceTier = value === "default" ? undefined : value;
    } else if (configId === CONFIG_ID_CATALOG_MODE && isEndpointMode(value)) {
      session.endpointMode = value;
      models = await this.getCatalog(config, value, true);
      if (!models.some((m) => m.id === session.modelId)) {
        session.modelId = pickDefaultModelId(models, config.defaultModel);
      }
    }

    session.updatedAt = new Date().toISOString();
    await this.persistSession(session);
    const configOptions = buildSessionConfigOptions({
      models,
      currentModelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      webSearch: session.webSearch,
      serviceTier: session.serviceTier,
      endpointMode: session.endpointMode,
    });
    return { configOptions };
  }

  private async handleSetModel(params: unknown): Promise<Record<string, unknown>> {
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const modelId = typeof rec["modelId"] === "string" ? rec["modelId"].trim() : "";
    if (!sessionId || !modelId) throw new JsonRpcError(-32602, "Missing sessionId or modelId");
    const result = await this.handleSetConfigOption({
      sessionId,
      configId: CONFIG_ID_MODEL,
      value: modelId,
    });
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: result["configOptions"],
    });
    return {};
  }

  private async handleSlashCommand(
    session: ActiveSession,
    config: ResolvedNanoGptConfig,
    models: ReadonlyArray<NanoGptCatalogModel>,
    text: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return false;
    const [rawCmd, ...restParts] = trimmed.split(/\s+/);
    const cmd = rawCmd?.slice(1).toLowerCase();
    const arg = restParts.join(" ").trim();

    if (cmd === "usage") {
      const endpoints = resolveEndpoints({
        endpointMode: session.endpointMode,
        baseUrl: config.baseUrl,
      });
      const [usage, balance] = await Promise.all([
        fetchSubscriptionUsage({ endpoints, apiKey: config.apiKey, signal }).catch(() => undefined),
        fetchBalance({ endpoints, apiKey: config.apiKey, signal }).catch(() => undefined),
      ]);
      const lines: Array<string> = [
        `### NanoGPT Account & Usage (\`${session.endpointMode}\` catalog)`,
        "",
      ];
      if (balance) {
        const usd = balance.usd_balance !== undefined && balance.usd_balance !== null ? `$${Number(balance.usd_balance).toFixed(4)}` : "n/a";
        const nano = balance.nano_balance !== undefined && balance.nano_balance !== null ? `${balance.nano_balance} XNO` : undefined;
        lines.push(`- **Balance**: ${usd}${nano ? ` · ${nano}` : ""}`);
      }
      if (usage?.active) {
        const daily = formatUsageWindow("Daily subscription", usage.dailyInputTokens ?? usage.daily);
        const weekly = formatUsageWindow("Weekly subscription", usage.weeklyInputTokens ?? usage.weekly);
        const monthly = formatUsageWindow("Monthly subscription", usage.monthlyInputTokens ?? usage.monthly);
        if (daily) lines.push(daily);
        if (weekly) lines.push(weekly);
        if (monthly) lines.push(monthly);
      } else {
        lines.push("- **Subscription**: inactive or not enabled on this account");
      }
      lines.push(`- **Active model**: \`${session.modelId}\` (${models.length} models in catalog)`);
      this.sendSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${lines.join("\n")}\n` },
      });
      return true;
    }

    if (cmd === "models") {
      const query = arg.toLowerCase();
      const filtered = query
        ? models.filter(
            (m) =>
              m.id.toLowerCase().includes(query) ||
              (m.name ?? "").toLowerCase().includes(query) ||
              (m.owned_by ?? "").toLowerCase().includes(query),
          )
        : models;
      const shown = filtered.slice(0, 30);
      const lines: Array<string> = [
        `### NanoGPT Models (${filtered.length} matching in \`${session.endpointMode}\` catalog)`,
        "",
        "| Model ID | Context | Capabilities | Pricing (per 1M) |",
        "| --- | --- | --- | --- |",
      ];
      for (const m of shown) {
        const ctx = m.context_length ? `${Math.round(m.context_length / 1000)}k` : "—";
        const caps = [
          m.capabilities?.reasoning ? "reasoning" : null,
          m.capabilities?.vision ? "vision" : null,
          modelSupportsTools(m) ? "tools" : null,
          m.subscription?.included ? "sub" : null,
        ]
          .filter(Boolean)
          .join(", ");
        const price =
          typeof m.pricing?.prompt === "number" && typeof m.pricing?.completion === "number"
            ? `$${m.pricing.prompt} / $${m.pricing.completion}`
            : m.subscription?.included
              ? "Subscription"
              : "—";
        lines.push(`| \`${m.id}\` | ${ctx} | ${caps || "—"} | ${price} |`);
      }
      if (filtered.length > shown.length) {
        lines.push("", `_Showing first ${shown.length} of ${filtered.length}. Pass a search term like \`/models claude\` to narrow._`);
      }
      this.sendSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${lines.join("\n")}\n` },
      });
      return true;
    }

    if (cmd === "compact") {
      if (session.messages.length < 4) {
        this.sendSessionUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Conversation is already compact.\n" },
        });
        return true;
      }
      const endpoints = resolveEndpoints({
        endpointMode: session.endpointMode,
        baseUrl: config.baseUrl,
      });
      const transcript = session.messages
        .map((m) => {
          const body =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n")
                : "";
          return `${m.role.toUpperCase()}: ${body.slice(0, 1500)}`;
        })
        .join("\n\n");
      const summary = await completeChat({
        endpoints,
        apiKey: config.apiKey,
        model: session.modelId,
        maxTokens: 1500,
        signal,
        messages: [
          {
            role: "system",
            content:
              "Summarize the conversation so far for a coding assistant resuming work. Keep key goals, file paths, decisions, and pending tasks.",
          },
          { role: "user", content: transcript },
        ],
      });
      session.messages = [
        { role: "user", content: `[Compacted conversation summary]\n${summary.trim()}` },
        { role: "assistant", content: "Understood. Continuing with the compacted context." },
      ];
      session.updatedAt = new Date().toISOString();
      await this.persistSession(session);
      this.sendSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Compacted conversation history.\n\n${summary.trim()}\n` },
      });
      return true;
    }

    return false;
  }

  private async handleSessionPrompt(params: unknown): Promise<Record<string, unknown>> {
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const session = this.sessions.get(sessionId);
    if (!session) throw new JsonRpcError(-32002, `Session not found: ${sessionId}`);

    const config = await this.getConfig();
    if (!config.apiKey) {
      throw new JsonRpcError(-32000, "Authentication required: set NANOGPT_API_KEY or sign in.");
    }

    const abortController = new AbortController();
    session.activeAbort = abortController;
    const signal = abortController.signal;

    try {
      const models = await this.getCatalog(config, session.endpointMode);
      const activeModel = models.find((m) => m.id === session.modelId);
      const canUseVision = modelSupportsVision(activeModel);
      const canUseTools = modelSupportsTools(activeModel);

      const promptBlocks = Array.isArray(rec["prompt"]) ? rec["prompt"] : [];
      const textParts: Array<string> = [];
      const imageParts: Array<NanoGptContentPart> = [];

      for (const block of promptBlocks) {
        if (!isRecord(block)) continue;
        if (block["type"] === "text" && typeof block["text"] === "string") {
          textParts.push(block["text"]);
        } else if (block["type"] === "resource" && isRecord(block["resource"])) {
          const res = block["resource"];
          const uri = typeof res["uri"] === "string" ? res["uri"] : "resource";
          if (typeof res["text"] === "string") {
            textParts.push(`[Resource: ${uri}]\n${res["text"]}`);
          }
        } else if (block["type"] === "resource_link") {
          const uri = typeof block["uri"] === "string" ? block["uri"] : "";
          const name = typeof block["name"] === "string" ? block["name"] : uri;
          if (uri) textParts.push(`[Linked resource: ${name} (${uri})]`);
        } else if (
          block["type"] === "image" &&
          typeof block["data"] === "string" &&
          typeof block["mimeType"] === "string"
        ) {
          if (canUseVision) {
            imageParts.push({
              type: "image_url",
              image_url: { url: `data:${block["mimeType"]};base64,${block["data"]}` },
            });
          } else {
            textParts.push(`[Attached image omitted: ${session.modelId} does not support vision]`);
          }
        }
      }

      const combinedText = textParts.join("\n").trim();
      if (!session.title && combinedText) {
        session.title = combinedText.replace(/\s+/g, " ").slice(0, 80);
      }

      if (imageParts.length === 0 && (await this.handleSlashCommand(session, config, models, combinedText, signal))) {
        return { stopReason: "end_turn" };
      }

      const userContent: string | ReadonlyArray<NanoGptContentPart> =
        imageParts.length > 0
          ? [...(combinedText ? [{ type: "text" as const, text: combinedText }] : []), ...imageParts]
          : combinedText;

      session.messages.push({ role: "user", content: userContent });

      const endpoints = resolveEndpoints({
        endpointMode: session.endpointMode,
        baseUrl: config.baseUrl,
      });
      const requestModel = resolveRequestModel(session.modelId, session.webSearch);
      const allTools = canUseTools
        ? [...BUILTIN_TOOLS, ...session.mcpBridge.tools.map((t) => t.definition)]
        : undefined;

      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalThoughtTokens = 0;
      let totalCachedTokens = 0;
      let lastUsage: NanoGptChatUsage | undefined;

      for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
        if (signal.aborted) {
          return { stopReason: "cancelled" };
        }

        let stepText = "";
        let stepReasoning = "";
        const toolCallAcc = new Map<
          number,
          { id: string; name: string; argumentsText: string }
        >();

        const systemMessage: NanoGptChatMessage = {
          role: "system",
          content: buildSystemPrompt(session.cwd, canUseTools, session.mcpBridge.tools.length > 0),
        };

        await streamChatCompletion({
          endpoints,
          apiKey: config.apiKey,
          model: requestModel,
          messages: [systemMessage, ...session.messages],
          tools: allTools,
          reasoningEffort: session.reasoningEffort,
          serviceTier: session.serviceTier,
          signal,
          onEvent: (event) => {
            switch (event.type) {
              case "reasoning_delta":
                stepReasoning += event.text;
                this.sendSessionUpdate(sessionId, {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: event.text },
                });
                break;
              case "text_delta":
                stepText += event.text;
                this.sendSessionUpdate(sessionId, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: event.text },
                });
                break;
              case "tool_call_delta": {
                const existing = toolCallAcc.get(event.index) ?? {
                  id: event.id ?? `call_${randomUUID().slice(0, 12)}`,
                  name: event.name ?? "",
                  argumentsText: "",
                };
                if (event.id) existing.id = event.id;
                if (event.name) existing.name = event.name;
                if (event.argumentsDelta) existing.argumentsText += event.argumentsDelta;
                toolCallAcc.set(event.index, existing);
                break;
              }
              case "usage":
                lastUsage = event.usage;
                totalInputTokens += event.usage.promptTokens;
                totalOutputTokens += event.usage.completionTokens;
                totalThoughtTokens += event.usage.reasoningTokens ?? 0;
                totalCachedTokens += event.usage.cachedInputTokens ?? 0;
                break;
              case "model":
              case "finish":
                break;
            }
          },
        });

        if (lastUsage) {
          const stepCost = estimateCostUsd(activeModel, lastUsage);
          if (stepCost !== undefined) session.cumulativeCostUsd += stepCost;
          const contextSize = activeModel?.context_length ?? 128_000;
          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "usage_update",
            used: lastUsage.promptTokens + lastUsage.completionTokens,
            size: contextSize,
            ...(session.cumulativeCostUsd > 0
              ? {
                  cost: {
                    amount: Math.round(session.cumulativeCostUsd * 1_000_000) / 1_000_000,
                    currency: "USD",
                  },
                }
              : {}),
          });
        }

        const toolCalls: Array<NanoGptToolCallPayload> = [...toolCallAcc.entries()]
          .sort((a, b) => a[0] - b[0])
          .filter(([, tc]) => tc.name.trim().length > 0)
          .map(([, tc]) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name.trim(), arguments: tc.argumentsText || "{}" },
          }));

        session.messages.push({
          role: "assistant",
          content: stepText || null,
          ...(stepReasoning ? { reasoning_content: stepReasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });

        if (toolCalls.length === 0) {
          break;
        }

        for (const call of toolCalls) {
          if (signal.aborted) {
            return { stopReason: "cancelled" };
          }
          const args = safeParseJsonObject(call.function.arguments);
          const toolName = call.function.name;
          const kind = toolKindForName(toolName);
          const title = toolTitleForCall(toolName, args);

          this.sendSessionUpdate(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title,
            name: toolName,
            kind,
            status: "in_progress",
            rawInput: args,
          });

          if (BUILTIN_TOOL_NAMES.has(toolName)) {
            let liveOutput = "";
            const outcome = await executeBuiltinTool({
              toolCallId: call.id,
              name: toolName,
              args,
              cwd: session.cwd,
              additionalDirectories: session.additionalDirectories,
              approvalState: session.approvalState,
              requestPermission: (req) => this.requestClientPermission(sessionId, req),
              onOutputChunk: (chunk) => {
                liveOutput += chunk;
                this.sendSessionUpdate(sessionId, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: call.id,
                  status: "in_progress",
                  content: [{ type: "content", content: { type: "text", text: liveOutput.slice(-16_000) } }],
                });
              },
              signal,
            });

            const contentBlocks: Array<Record<string, unknown>> = [];
            if (outcome.diff) {
              contentBlocks.push({
                type: "diff",
                path: outcome.diff.path,
                oldText: outcome.diff.oldText,
                newText: outcome.diff.newText,
              });
            }
            contentBlocks.push({
              type: "content",
              content: { type: "text", text: outcome.resultText },
            });

            this.sendSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: call.id,
              title: outcome.title,
              kind: outcome.kind,
              status: outcome.status,
              content: contentBlocks,
              ...(outcome.locations ? { locations: outcome.locations } : {}),
              ...(outcome.rawOutput !== undefined ? { rawOutput: outcome.rawOutput } : {}),
            });

            session.messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: toolName,
              content: outcome.resultText,
            });
          } else {
            const mcpResult = await session.mcpBridge.callTool(toolName, args, signal);
            this.sendSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: call.id,
              status: mcpResult.isError ? "failed" : "completed",
              content: [{ type: "content", content: { type: "text", text: mcpResult.text } }],
            });
            session.messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: toolName,
              content: mcpResult.text,
            });
          }
        }
      }

      session.updatedAt = new Date().toISOString();
      await this.persistSession(session);

      return {
        stopReason: signal.aborted ? "cancelled" : "end_turn",
        ...(totalInputTokens > 0 || totalOutputTokens > 0
          ? {
              usage: {
                inputTokens: totalInputTokens,
                outputTokens: totalOutputTokens,
                totalTokens: totalInputTokens + totalOutputTokens,
                ...(totalThoughtTokens > 0 ? { thoughtTokens: totalThoughtTokens } : {}),
                ...(totalCachedTokens > 0 ? { cachedReadTokens: totalCachedTokens } : {}),
              },
            }
          : {}),
      };
    } catch (err) {
      if (signal.aborted) {
        return { stopReason: "cancelled" };
      }
      if (err instanceof NanoGptApiError) {
        if (err.isAuthError) {
          throw new JsonRpcError(-32000, err.message);
        }
        throw new JsonRpcError(-32001, err.message, {
          status: err.status,
          retryAfterSeconds: err.retryAfterSeconds,
        });
      }
      throw err;
    } finally {
      if (session.activeAbort === abortController) {
        session.activeAbort = undefined;
      }
    }
  }

  private handleSessionCancel(params: unknown): void {
    const rec = isRecord(params) ? params : {};
    const sessionId = typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
    const session = this.sessions.get(sessionId);
    session?.activeAbort?.abort();
  }

  private async dispatchRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.handleInitialize();
      case "authenticate":
        return this.handleAuthenticate();
      case "session/new":
        return this.handleSessionNew(params);
      case "session/load":
        return this.handleSessionLoad(params);
      case "session/fork":
        return this.handleSessionFork(params);
      case "session/list":
        return this.handleSessionList(params);
      case "session/delete":
        return this.handleSessionDelete(params);
      case "session/set_config_option":
        return this.handleSetConfigOption(params);
      case "session/set_model":
        return this.handleSetModel(params);
      case "session/prompt":
        return this.handleSessionPrompt(params);
      default:
        throw new JsonRpcError(-32601, `Method not found: ${method}`);
    }
  }

  private handleMessage(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      this.writeLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    // Response to an outgoing agent -> client request (e.g. session/request_permission).
    if (msg.method === undefined && typeof msg.id === "number") {
      const pending = this.pendingClientRequests.get(msg.id);
      if (pending) {
        this.pendingClientRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Notification (no id).
    if (msg.id === undefined) {
      if (msg.method === "session/cancel") {
        this.handleSessionCancel(msg.params);
      }
      return;
    }

    // Client -> agent request.
    const requestId = msg.id;
    const method = msg.method ?? "";
    void this.dispatchRequest(method, msg.params)
      .then((result) => {
        this.writeLine({ jsonrpc: "2.0", id: requestId, result });
      })
      .catch((err: unknown) => {
        if (err instanceof JsonRpcError) {
          this.writeLine({
            jsonrpc: "2.0",
            id: requestId,
            error: {
              code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { data: err.data } : {}),
            },
          });
        } else {
          this.writeLine({
            jsonrpc: "2.0",
            id: requestId,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      });
  }

  async run(): Promise<void> {
    const rl = readline.createInterface({
      input: this.stdin,
      crlfDelay: Infinity,
    });

    return await new Promise<void>((resolve) => {
      rl.on("line", (line) => {
        this.handleMessage(line);
      });
      rl.on("close", () => {
        void Promise.all(
          [...this.sessions.values()].map(async (session) => {
            session.activeAbort?.abort();
            await session.mcpBridge.close().catch(() => undefined);
          }),
        ).finally(() => resolve());
      });
    });
  }
}
