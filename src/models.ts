import type { NanoGptCatalogModel, NanoGptChatUsage } from "./api.js";
import type { NanoGptEndpointMode } from "./config.js";

export type NanoGptWebSearchMode = "off" | "online" | "deep";

export const CONFIG_ID_MODEL = "model";
export const CONFIG_ID_REASONING = "reasoning_effort";
export const CONFIG_ID_WEB_SEARCH = "web_search";
export const CONFIG_ID_SERVICE_TIER = "service_tier";
export const CONFIG_ID_CATALOG_MODE = "catalog_mode";

export interface AcpSelectOption {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionConfigOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly type: "select";
  readonly currentValue: string;
  readonly options: ReadonlyArray<AcpSelectOption>;
}

export interface AcpModelInfo {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string | null;
  readonly _meta?: Record<string, unknown>;
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "Off",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  on: "On",
};

function formatEffortLabel(effort: string): string {
  const known = EFFORT_LABELS[effort.toLowerCase()];
  if (known !== undefined) return known;
  return effort.slice(0, 1).toUpperCase() + effort.slice(1);
}

export function extractReasoningEfforts(model: NanoGptCatalogModel | undefined): {
  readonly efforts: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly defaultEffort?: string;
} {
  if (!model) return { efforts: [] };
  const raw = model.reasoning?.supported_efforts ?? model.reasoning_efforts ?? [];
  const seen = new Set<string>();
  const efforts: Array<{ readonly value: string; readonly label: string }> = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    efforts.push({ value: trimmed, label: formatEffortLabel(trimmed) });
  }
  if (efforts.length > 0) {
    const def = model.reasoning?.default_effort?.trim();
    const defaultEffort = def && seen.has(def) ? def : efforts[0]?.value;
    return { efforts, ...(defaultEffort ? { defaultEffort } : {}) };
  }
  if (model.capabilities?.reasoning === true && model.reasoning?.toggleable === true) {
    return {
      efforts: [
        { value: "off", label: "Off" },
        { value: "on", label: "On" },
      ],
      defaultEffort: model.reasoning.default_enabled === false ? "off" : "on",
    };
  }
  return { efforts: [] };
}

export function extractServiceTiers(model: NanoGptCatalogModel | undefined): ReadonlyArray<string> {
  if (!model) return [];
  const tiers = model.supported_service_tiers ?? [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const tier of tiers) {
    const trimmed = tier.trim();
    if (!trimmed || trimmed.toLowerCase() === "default" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function modelSupportsTools(model: NanoGptCatalogModel | undefined): boolean {
  if (!model) return true;
  if (model.capabilities?.tool_calling === false) return false;
  if (model.capabilities?.tool_calling === true) return true;
  if (Array.isArray(model.supported_parameters)) {
    return model.supported_parameters.includes("tools");
  }
  return true;
}

export function modelSupportsVision(model: NanoGptCatalogModel | undefined): boolean {
  return model?.capabilities?.vision === true;
}

export function resolveRequestModel(modelId: string, webSearch: NanoGptWebSearchMode): string {
  const base = modelId.replace(/:online(?:\/linkup-deep)?$/i, "");
  if (webSearch === "deep") return `${base}:online/linkup-deep`;
  if (webSearch === "online") return `${base}:online`;
  return base;
}

export function estimateCostUsd(
  model: NanoGptCatalogModel | undefined,
  usage: NanoGptChatUsage,
): number | undefined {
  const promptRate = model?.pricing?.prompt;
  const completionRate = model?.pricing?.completion;
  if (typeof promptRate !== "number" && typeof completionRate !== "number") return undefined;
  // NanoGPT detailed pricing is per 1M tokens.
  const inputCost = ((promptRate ?? 0) * usage.promptTokens) / 1_000_000;
  const outputCost = ((completionRate ?? 0) * usage.completionTokens) / 1_000_000;
  const total = inputCost + outputCost;
  return Number.isFinite(total) && total >= 0 ? Math.round(total * 1_000_000) / 1_000_000 : undefined;
}

function formatModelDescription(model: NanoGptCatalogModel): string | null {
  const parts: Array<string> = [];
  if (model.owned_by?.trim()) parts.push(model.owned_by.trim());
  if (typeof model.context_length === "number" && model.context_length > 0) {
    parts.push(`${Math.round(model.context_length / 1000)}k ctx`);
  }
  if (model.subscription?.included === true) {
    parts.push("subscription");
  } else if (
    typeof model.pricing?.prompt === "number" &&
    typeof model.pricing?.completion === "number"
  ) {
    parts.push(`$${model.pricing.prompt}/$${model.pricing.completion} per 1M`);
  }
  if (parts.length > 0) return parts.join(" · ");
  return model.description?.trim() || null;
}

export function toAcpModelInfo(model: NanoGptCatalogModel): AcpModelInfo {
  const { efforts, defaultEffort } = extractReasoningEfforts(model);
  const meta: Record<string, unknown> = {
    supportsReasoningEffort: efforts.length > 0,
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
    ...(typeof model.context_length === "number" ? { contextLength: model.context_length } : {}),
    ...(typeof model.max_output_tokens === "number"
      ? { maxOutputTokens: model.max_output_tokens }
      : {}),
    ...(model.owned_by ? { ownedBy: model.owned_by } : {}),
    ...(model.capabilities?.vision === true ? { supportsVision: true } : {}),
    ...(model.capabilities?.audio_input === true ? { supportsAudioInput: true } : {}),
    supportsTools: modelSupportsTools(model),
  };

  return {
    modelId: model.id,
    name: model.name?.trim() || model.id,
    description: formatModelDescription(model),
    _meta: meta,
  };
}

export function buildSessionConfigOptions(input: {
  readonly models: ReadonlyArray<NanoGptCatalogModel>;
  readonly currentModelId: string;
  readonly reasoningEffort?: string;
  readonly webSearch: NanoGptWebSearchMode;
  readonly serviceTier?: string;
  readonly endpointMode: NanoGptEndpointMode;
}): ReadonlyArray<AcpSessionConfigOption> {
  const activeModel = input.models.find((m) => m.id === input.currentModelId);
  const options: Array<AcpSessionConfigOption> = [];

  if (input.models.length > 0) {
    options.push({
      id: CONFIG_ID_MODEL,
      name: "Model",
      description: "NanoGPT model from the live catalog.",
      category: "model",
      type: "select",
      currentValue: input.currentModelId,
      options: input.models.map((model) => ({
        value: model.id,
        name: model.name?.trim() || model.id,
        ...(formatModelDescription(model) ? { description: formatModelDescription(model)! } : {}),
      })),
    });
  }

  const { efforts, defaultEffort } = extractReasoningEfforts(activeModel);
  if (efforts.length > 0) {
    const validEffort =
      input.reasoningEffort && efforts.some((e) => e.value === input.reasoningEffort)
        ? input.reasoningEffort
        : (defaultEffort ?? efforts[0]!.value);
    options.push({
      id: CONFIG_ID_REASONING,
      name: "Reasoning",
      description: "Reasoning effort level supported by the selected model.",
      category: "thought_level",
      type: "select",
      currentValue: validEffort,
      options: efforts.map((effort) => ({ value: effort.value, name: effort.label })),
    });
  }

  options.push({
    id: CONFIG_ID_WEB_SEARCH,
    name: "Web search",
    description: "Enable NanoGPT live web search (:online or :online/linkup-deep).",
    category: "model_config",
    type: "select",
    currentValue: input.webSearch,
    options: [
      { value: "off", name: "Off" },
      { value: "online", name: "Standard (:online)" },
      { value: "deep", name: "Deep (:online/linkup-deep)" },
    ],
  });

  const tiers = extractServiceTiers(activeModel);
  if (tiers.length > 0) {
    const currentTier =
      input.serviceTier && tiers.includes(input.serviceTier) ? input.serviceTier : "default";
    options.push({
      id: CONFIG_ID_SERVICE_TIER,
      name: "Service tier",
      description: "Routing/latency tier offered by this model.",
      category: "model_config",
      type: "select",
      currentValue: currentTier,
      options: [
        { value: "default", name: "Standard" },
        ...tiers.map((tier) => ({
          value: tier,
          name: tier.slice(0, 1).toUpperCase() + tier.slice(1),
        })),
      ],
    });
  }

  options.push({
    id: CONFIG_ID_CATALOG_MODE,
    name: "Catalog",
    description: "Switch between all NanoGPT models, subscription-only, or pay-as-you-go.",
    category: "other",
    type: "select",
    currentValue: input.endpointMode,
    options: [
      { value: "all", name: "All models" },
      { value: "subscription", name: "Subscription only" },
      { value: "paid", name: "Pay-as-you-go only" },
    ],
  });

  return options;
}

const PREFERRED_DEFAULTS = [
  "anthropic/claude-sonnet-4.6",
  "anthropic/claude-opus-4.6",
  "openai/gpt-5.2",
  "moonshotai/kimi-k3.1-pro",
  "deepseek/deepseek-v3.2-thinking",
  "deepseek/deepseek-v3.2",
  "anthropic/claude-sonnet-4-5",
  "openai/gpt-4o",
];

const PREFERRED_PREFIXES = [
  "anthropic/claude-",
  "openai/gpt-5",
  "openai/o3",
  "openai/o4",
  "google/gemini-2.5",
  "google/gemini-3",
  "google/gemini-4",
];

/**
 * Ranks catalog models so pinned, flagship, and newest tool-capable models appear first.
 * This also ensures key models stay within clients that cap advertised model lists (e.g. 256).
 */
export function sortCatalogModels(
  models: ReadonlyArray<NanoGptCatalogModel>,
  options?: {
    readonly pinnedModels?: ReadonlyArray<string>;
    readonly defaultModel?: string;
  },
): ReadonlyArray<NanoGptCatalogModel> {
  const pinnedOrder = new Map<string, number>();
  let idx = 0;
  for (const id of options?.pinnedModels ?? []) {
    if (!pinnedOrder.has(id)) pinnedOrder.set(id, idx++);
  }
  if (options?.defaultModel && !pinnedOrder.has(options.defaultModel)) {
    pinnedOrder.set(options.defaultModel, idx++);
  }

  const preferredOrder = new Map<string, number>(PREFERRED_DEFAULTS.map((id, i) => [id, i]));

  const rankOf = (model: NanoGptCatalogModel): number => {
    const pinned = pinnedOrder.get(model.id);
    if (pinned !== undefined) return pinned;
    const preferred = preferredOrder.get(model.id);
    if (preferred !== undefined) return 1_000 + preferred;
    if (PREFERRED_PREFIXES.some((prefix) => model.id.startsWith(prefix))) {
      return modelSupportsTools(model) ? 2_000 : 4_000;
    }
    return modelSupportsTools(model) ? 3_000 : 5_000;
  };

  return [...models].sort((a, b) => {
    const rankDiff = rankOf(a) - rankOf(b);
    if (rankDiff !== 0) return rankDiff;
    const createdDiff = (b.created ?? 0) - (a.created ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });
}

export function pickDefaultModelId(
  models: ReadonlyArray<NanoGptCatalogModel>,
  configuredDefault?: string,
): string {
  if (configuredDefault && models.some((m) => m.id === configuredDefault)) {
    return configuredDefault;
  }
  for (const preferred of PREFERRED_DEFAULTS) {
    if (models.some((m) => m.id === preferred)) return preferred;
  }
  const withReasoning = models.find((m) => extractReasoningEfforts(m).efforts.length > 0);
  if (withReasoning) return withReasoning.id;
  return models[0]?.id ?? configuredDefault ?? "anthropic/claude-sonnet-4.6";
}
