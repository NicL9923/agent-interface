import type { ModelProvider } from "../../shared/types.js";
import { childEnv, type ChildEnv } from "../child-env.js";
import {
  ACP_CANCELLED,
  acpAdvertisedValues,
  acpRecords,
  acpString,
  acpTokenCount,
  type AcpObject,
} from "./acp-protocol.js";
import {
  MCP_TOOL_TIMEOUT_MS,
  sanitizeUsage,
  type HarnessEvent,
  type HarnessQuestion,
  type HarnessSessionSpec,
} from "./driver.js";
import { acpRecord } from "./json-rpc-stdio.js";
import { OPENROUTER_BACKUP_MODELS } from "./openrouter-models.js";

export const OPENCODE_DEFAULT_DB = "wildbots.db";
export const OPENCODE_PROVIDER_ID = "openrouter";

/**
 * Environment variables stripped from inherited, driver-configured, and per-session env before the
 * driver applies its own isolation settings. Prevents ambient or integration overrides from
 * redirecting OpenCode config, database, or server auth.
 */
const OPENCODE_STRIPPED_ENV = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CLI_CONFIG_CONTENT",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
  "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
  "OPENCODE_DISABLE_AUTOUPDATE",
  "OPENCODE_DISABLE_FILEWATCHER",
  "OPENCODE_FILEWATCHER_DISABLE",
  "OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER",
  "OPENCODE_DISABLE_FREE_MODELS",
  "OPENCODE_DISABLE_MODELS_FETCH",
  "OPENCODE_MODELS_PATH",
  "OPENCODE_MODELS_URL",
  "OPENCODE_DB",
  "OPENCODE_DISABLE_CHANNEL_DB",
  "OPENCODE_PASSWORD",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_FLAGS",
  "OPENCODE_TEST_HOME",
  "OPENCODE_CLIENT",
  "OPENCODE_API_KEY",
] as const;

const CONFIRM_YES = new Set([
  "allow",
  "allow once",
  "once",
  "yes",
  "y",
  "true",
  "approve",
  "accept",
  "confirm",
  "ok",
]);

const REASONING_FALLBACK_ORDER: Readonly<Record<string, readonly string[]>> = {
  none: ["none", "off", "disabled", "default"],
  off: ["none", "off", "disabled", "default"],
  minimal: ["minimal", "low", "default"],
  low: ["low", "minimal", "default"],
  medium: ["medium", "thinking", "default"],
  high: ["high", "thinking", "max"],
  xhigh: ["xhigh", "max", "high"],
  max: ["max", "xhigh", "high"],
  ultra: ["ultra", "max", "xhigh", "high"],
};

interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

interface OpenCodePolicyRule {
  action: string;
  resource: string;
  effect: "allow" | "deny";
}

interface OpenCodeConfigDocument {
  update: "disable";
  share: "disabled";
  automations: false;
  warming: false;
  default_agent: "build";
  mcp: { timeout: { execution: number } };
  policies: OpenCodePolicyRule[];
  permissions: OpenCodePermissionRule[];
  agents: {
    title: { disabled: true };
    summary: { disabled: true };
    build?: {
      system: string;
    };
  };
}

/**
 * Builds the per-session `opencode.json` placed inside an isolated `OPENCODE_CONFIG_DIR`.
 *
 * OpenCode v2's default `build` agent starts with `{ action: "*", resource: "*", effect: "allow" }`,
 * and `ConfigAgentPlugin` appends top-level `permissions` onto every built-in agent (last match
 * wins). Explicit top-level `permissions` plus `policies` guarantee OpenRouter-only access, no
 * ambient plugins/skills/stored accounts/saved approvals, no unsafe shell/write/MCP auto-approval
 * when `fullPermissions` is false, and full tool denial when `noTools` is true.
 */
export function buildOpenCodeConfig(
  spec: Pick<HarnessSessionSpec, "fullPermissions" | "noTools" | "systemPrompt">,
): OpenCodeConfigDocument {
  const policies: OpenCodePolicyRule[] = [
    { action: "experimental.permission.save", resource: "*", effect: "deny" },
    { action: "experimental.server.pair", resource: "*", effect: "deny" },
    { action: "integration.use", resource: "*#*", effect: "deny" },
    { action: "plugin.use", resource: "*", effect: "deny" },
    { action: "skill.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: OPENCODE_PROVIDER_ID, effect: "allow" },
    ...(spec.noTools ? [{ action: "tool.use", resource: "*", effect: "deny" as const }] : []),
  ];

  const permissions: OpenCodePermissionRule[] = spec.noTools
    ? [{ action: "*", resource: "*", effect: "deny" }]
    : spec.fullPermissions
      ? [{ action: "*", resource: "*", effect: "allow" }]
      : [
          { action: "*", resource: "*", effect: "ask" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "question", resource: "*", effect: "allow" },
        ];

  const system = spec.systemPrompt?.trim() ? spec.systemPrompt : undefined;
  return {
    update: "disable",
    share: "disabled",
    automations: false,
    warming: false,
    default_agent: "build",
    mcp: { timeout: { execution: MCP_TOOL_TIMEOUT_MS } },
    policies,
    permissions,
    agents: {
      title: { disabled: true },
      summary: { disabled: true },
      ...(system !== undefined ? { build: { system } } : {}),
    },
  };
}

export interface BuildOpenCodeEnvOptions {
  configured?: Readonly<Record<string, string>> | undefined;
  values?: Readonly<Record<string, string>> | undefined;
  unset?: readonly string[] | undefined;
  otherUser?: boolean | undefined;
  configDir?: string | undefined;
  xdg?:
    | {
        configHome: string;
        dataHome: string;
        stateHome: string;
        cacheHome: string;
      }
    | undefined;
  dbPath?: string | undefined;
  disableModelsFetch?: boolean | undefined;
}

/**
 * Builds the sanitized child environment for an OpenCode v2 process. Control variables are applied
 * last so neither ambient env nor per-bot integration variables can override isolation boundaries.
 */
export function buildOpenCodeEnv(options: BuildOpenCodeEnvOptions): ChildEnv {
  const base = options.otherUser
    ? childEnv({ inherit: "nothing", values: options.values })
    : childEnv({
        driver: "opencode",
        configured: options.configured,
        unset: [...(options.unset ?? []), ...OPENCODE_STRIPPED_ENV],
        values: options.values,
      });
  const stripped = base.without(...OPENCODE_STRIPPED_ENV);
  const control: Record<string, string> = {
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    ...(options.configDir !== undefined ? { OPENCODE_CONFIG_DIR: options.configDir } : {}),
    ...(options.xdg !== undefined
      ? {
          XDG_CONFIG_HOME: options.xdg.configHome,
          XDG_DATA_HOME: options.xdg.dataHome,
          XDG_STATE_HOME: options.xdg.stateHome,
          XDG_CACHE_HOME: options.xdg.cacheHome,
        }
      : {}),
    ...(options.dbPath !== undefined ? { OPENCODE_DB: options.dbPath } : {}),
    ...(options.disableModelsFetch ? { OPENCODE_DISABLE_MODELS_FETCH: "1" } : {}),
  };
  return stripped.with(control);
}

/** Extracts a semver version from `opencode --version` output such as `opencode v2.7.0`. */
export function parseOpenCodeVersion(output: string): string | undefined {
  return /\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/i.exec(output)?.[1];
}

export function openCodeFallbackProviders(warning: string): ModelProvider[] {
  return [
    {
      id: OPENCODE_PROVIDER_ID,
      name: "OpenRouter",
      authenticated: false,
      warning,
      models: OPENROUTER_BACKUP_MODELS.map((model) => ({ ...model, available: false })),
    },
  ];
}

/**
 * Extracts only OpenRouter models from an OpenCode ACP `model` config option, preserving nested
 * slashes in model IDs such as `anthropic/claude-sonnet-4.5` or `openrouter/auto`.
 */
export function openRouterModelsFromOption(modelOption: AcpObject | undefined): ModelProvider[] {
  if (!modelOption) return [];
  const prefix = `${OPENCODE_PROVIDER_ID}/`;
  const models: ModelProvider["models"] = [];
  const seen = new Set<string>();
  for (const option of acpAdvertisedValues(modelOption.options)) {
    const value = acpString(option.value ?? option.id)?.trim();
    if (!value || !value.startsWith(prefix)) continue;
    const modelId = value.slice(prefix.length);
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    const rawName = acpString(option.name)?.trim();
    let modelName = modelId;
    if (rawName) {
      const sep = rawName.indexOf(" / ");
      modelName =
        sep > 0 && sep + 3 < rawName.length ? rawName.slice(sep + 3).trim() || modelId : rawName;
    }
    models.push({ id: modelId, name: modelName, available: true });
  }
  if (models.length === 0) return [];
  return [
    {
      id: OPENCODE_PROVIDER_ID,
      name: "OpenRouter",
      authenticated: true,
      models,
    },
  ];
}

/**
 * Validates that a session targets OpenRouter with a non-empty model ID and resolves the exact ACP
 * `model` value (`openrouter/<modelId>`). Checks advertised options first so models with nested
 * `openrouter/` prefixes (such as `openrouter/auto` -> `openrouter/openrouter/auto`) are never
 * mis-stripped, and rejects any non-OpenRouter provider.
 */
export function resolveOpenCodeModelValue(
  provider: string | undefined,
  model: string,
  modelOption: AcpObject | undefined,
): string {
  const trimmedProvider = provider?.trim().toLowerCase() || undefined;
  if (trimmedProvider !== undefined && trimmedProvider !== OPENCODE_PROVIDER_ID) {
    throw new Error(
      `OpenCode only supports the ${OPENCODE_PROVIDER_ID} provider in WildBots, got "${provider}".`,
    );
  }
  const trimmedModel = model.trim();
  if (!trimmedModel) {
    throw new Error("OpenCode requires an explicit OpenRouter model ID.");
  }
  const advertised = new Set(
    acpAdvertisedValues(modelOption?.options)
      .map((item) => acpString(item.value ?? item.id))
      .filter((value): value is string => Boolean(value)),
  );
  const qualified = `${OPENCODE_PROVIDER_ID}/${trimmedModel}`;
  if (advertised.has(qualified)) return qualified;
  if (trimmedModel.startsWith(`${OPENCODE_PROVIDER_ID}/`) && advertised.has(trimmedModel)) {
    return trimmedModel;
  }
  return qualified;
}

/** Maps a WildBots reasoning level onto an advertised OpenCode ACP `effort` variant value. */
export function resolveOpenCodeEffortValue(
  reasoning: string | undefined,
  effortOption: AcpObject | undefined,
): string | undefined {
  const raw = reasoning?.trim().toLowerCase();
  if (!raw || !effortOption) return undefined;
  const advertised = new Set(
    acpAdvertisedValues(effortOption.options)
      .map((item) => acpString(item.value ?? item.id))
      .filter((value): value is string => Boolean(value)),
  );
  if (advertised.has(raw)) return raw;
  const candidates = REASONING_FALLBACK_ORDER[raw] ?? [raw];
  return candidates.find((candidate) => advertised.has(candidate));
}

/** Extracts context usage and running-session cost from an OpenCode ACP `usage_update` frame. */
export function openCodeUsageFromUpdate(
  turnId: string,
  update: AcpObject,
  session: { id: string; resumed: boolean },
): Extract<HarnessEvent, { type: "usage.reported" }> | undefined {
  const counts = sanitizeUsage({
    contextTokens: acpTokenCount(update.used ?? update.contextTokens),
    contextWindow: acpTokenCount(update.size ?? update.contextWindow),
  });
  const costObj = acpRecord(update.cost);
  const amount = costObj?.amount;
  const currency = acpString(costObj?.currency)?.toUpperCase();
  const hasUsdCost =
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    (currency === undefined || currency === "USD");
  if (Object.keys(counts).length === 0 && !hasUsdCost) return undefined;
  return {
    type: "usage.reported",
    turnId,
    ...counts,
    ...(hasUsdCost ? { cost: { usd: amount, runningSession: session } } : {}),
  };
}

/**
 * Extracts per-turn token counts from an OpenCode ACP `session/prompt` response.
 * OpenCode's `TokenUsage.total` treats `input`, `output`, `reasoning`, `cache.read`, and
 * `cache.write` as disjoint, so cache writes add into `inputTokens` and thought tokens add into
 * `outputTokens`.
 */
export function openCodeUsageFromPromptResult(
  turnId: string,
  value: unknown,
): Extract<HarnessEvent, { type: "usage.reported" }> | undefined {
  const usage = acpRecord(value);
  if (!usage) return undefined;
  const input = acpTokenCount(usage.inputTokens);
  const cacheWrite = acpTokenCount(usage.cachedWriteTokens);
  const cacheRead = acpTokenCount(usage.cachedReadTokens ?? usage.cachedInputTokens);
  const output = acpTokenCount(usage.outputTokens);
  const thought = acpTokenCount(usage.thoughtTokens);
  const counts = sanitizeUsage({
    inputTokens:
      input !== undefined || cacheWrite !== undefined
        ? (input ?? 0) + (cacheWrite ?? 0)
        : undefined,
    cachedInputTokens: cacheRead,
    outputTokens:
      output !== undefined || thought !== undefined ? (output ?? 0) + (thought ?? 0) : undefined,
    contextTokens: acpTokenCount(usage.used ?? usage.contextTokens),
    contextWindow: acpTokenCount(usage.size ?? usage.contextWindow),
  });
  if (Object.keys(counts).length === 0) return undefined;
  return {
    type: "usage.reported",
    turnId,
    ...counts,
  };
}

/** Selects `allow_once` only (never `allow_always`) when auto-approving under `fullPermissions`. */
export function openCodeAutoPermissionOutcome(options: AcpObject[]): AcpObject {
  const allowOnce = options.find(
    (option) => option.kind === "allow_once" && typeof option.optionId === "string",
  );
  return {
    outcome: allowOnce ? { outcome: "selected", optionId: allowOnce.optionId } : ACP_CANCELLED,
  };
}

/** Selects `reject_once` when rejecting a permission request, falling back to `cancelled`. */
export function openCodeRejectPermissionOutcome(options: AcpObject[]): AcpObject {
  const reject = options.find(
    (option) => option.kind === "reject_once" && typeof option.optionId === "string",
  );
  return {
    outcome: reject ? { outcome: "selected", optionId: reject.optionId } : ACP_CANCELLED,
  };
}

function summarizeInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      const json = JSON.stringify(input, null, 2);
      if (json === undefined) return undefined;
      text = json;
    } catch {
      return undefined;
    }
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed === "{}") return undefined;
  return trimmed.length <= 2_000 ? trimmed : `${trimmed.slice(0, 2_000)}…`;
}

/** Converts an ACP `session/request_permission` prompt into a WildBots Allow/Deny question. */
export function questionFromOpenCodePermission(params: AcpObject): {
  title: string;
  prompt: string;
  question: HarnessQuestion;
  options: AcpObject[];
} {
  const options = acpRecords(params.options);
  const toolCall = acpRecord(params.toolCall);
  const toolName =
    acpString(toolCall?.name) ?? acpString(toolCall?.title) ?? acpString(toolCall?.kind) ?? "tool";
  const toolTitle = acpString(toolCall?.title)?.trim();
  const detailLines: string[] = [];
  if (toolTitle && toolTitle !== toolName) detailLines.push(toolTitle);
  const contentTexts = acpRecords(toolCall?.content).flatMap((entry) => {
    const inner = acpRecord(entry.content);
    const text = inner?.type === "text" ? acpString(inner.text)?.trim() : undefined;
    return text ? [text] : [];
  });
  detailLines.push(...contentTexts);
  const inputSummary = summarizeInput(toolCall?.rawInput);
  if (inputSummary) detailLines.push(inputSummary);
  const title = `Allow ${toolName}?`;
  const prompt = detailLines.length > 0 ? `${title}\n${detailLines.join("\n")}` : title;
  const id = acpString(toolCall?.toolCallId)?.trim() || "permission";
  return {
    title,
    prompt,
    question: {
      id,
      header: title,
      question: prompt,
      options: ["Allow", "Deny"],
      multiple: false,
    },
    options,
  };
}

/** Maps a WildBots Allow/Deny answer to an OpenCode ACP permission outcome (`allow_once` or reject). */
export function resolveOpenCodePermissionReply(
  options: AcpObject[],
  questionId: string,
  answers: Record<string, string> | undefined,
): AcpObject {
  if (answers === undefined) return { outcome: ACP_CANCELLED };
  const raw = Object.hasOwn(answers, questionId)
    ? acpString(answers[questionId])?.trim()
    : Object.values(answers)
        .map((value) => acpString(value)?.trim())
        .find(Boolean);
  if (!raw) return openCodeRejectPermissionOutcome(options);
  if (CONFIRM_YES.has(raw.toLowerCase())) return openCodeAutoPermissionOutcome(options);
  return openCodeRejectPermissionOutcome(options);
}

interface ElicitationChoice {
  value: string;
  label: string;
}

interface ParsedElicitationField {
  key: string;
  customKey?: string | undefined;
  kind: "string" | "number" | "integer" | "boolean" | "array";
  choices?: ElicitationChoice[] | undefined;
  question: HarnessQuestion;
}

function parseEnumChoices(raw: unknown): ElicitationChoice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const choices: ElicitationChoice[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      choices.push({ value: item, label: item });
      continue;
    }
    const rec = acpRecord(item);
    const val = acpString(rec?.const ?? rec?.value);
    if (!val) continue;
    choices.push({ value: val, label: acpString(rec?.title ?? rec?.label)?.trim() || val });
  }
  return choices.length > 0 ? choices : undefined;
}

/** Parses an ACP `elicitation/create` form request into WildBots questions + answer encoder. */
export function parseOpenCodeElicitation(params: AcpObject):
  | {
      title?: string | undefined;
      prompt: string;
      questions: HarnessQuestion[];
      buildContent: (answers: Record<string, string>) => Record<string, unknown> | undefined;
    }
  | undefined {
  const schema = acpRecord(params.requestedSchema);
  const properties = acpRecord(schema?.properties);
  if (!properties) return undefined;

  const entries = Object.entries(properties);
  const customKeys = new Set<string>();
  for (const [key] of entries) {
    if (key.endsWith("_custom") && Object.hasOwn(properties, key.slice(0, -"_custom".length))) {
      customKeys.add(key);
    }
  }

  const fields: ParsedElicitationField[] = [];
  for (const [key, rawProp] of entries) {
    if (customKeys.has(key)) continue;
    const prop = acpRecord(rawProp);
    if (!prop) continue;
    const type = acpString(prop.type) ?? "string";
    const items = acpRecord(prop.items);
    const choices =
      type === "array"
        ? parseEnumChoices(items?.anyOf ?? items?.oneOf ?? items?.enum)
        : parseEnumChoices(prop.oneOf ?? prop.anyOf ?? prop.enum);
    const header = acpString(prop.title)?.trim() || undefined;
    const description = acpString(prop.description)?.trim() || undefined;
    const promptText = description || header || key;
    const kind: ParsedElicitationField["kind"] =
      type === "array" || type === "boolean" || type === "number" || type === "integer"
        ? type
        : "string";
    const customKey = customKeys.has(`${key}_custom`) ? `${key}_custom` : undefined;
    fields.push({
      key,
      customKey,
      kind,
      choices,
      question: {
        id: key,
        ...(header ? { header } : {}),
        question: promptText,
        ...(choices
          ? { options: choices.map((choice) => choice.label) }
          : kind === "boolean"
            ? { options: ["Yes", "No"] }
            : {}),
        multiple: kind === "array",
      },
    });
  }

  if (fields.length === 0) return undefined;
  const message = acpString(params.message)?.trim();
  const buildContent = (answers: Record<string, string>): Record<string, unknown> | undefined => {
    const content: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = Object.hasOwn(answers, field.key)
        ? acpString(answers[field.key])
        : fields.length === 1
          ? acpString(Object.values(answers)[0])
          : undefined;
      if (raw === undefined) continue;
      const trimmed = raw.trim();
      if (field.kind === "boolean") {
        content[field.key] = CONFIRM_YES.has(trimmed.toLowerCase());
        continue;
      }
      if (field.kind === "number" || field.kind === "integer") {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return undefined;
        content[field.key] = field.kind === "integer" ? Math.round(parsed) : parsed;
        continue;
      }
      if (field.kind === "array") {
        const parts = trimmed
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        const matched: string[] = [];
        const custom: string[] = [];
        for (const part of parts) {
          const choice = field.choices?.find((item) => item.label === part || item.value === part);
          if (choice) matched.push(choice.value);
          else if (field.customKey) custom.push(part);
          else matched.push(part);
        }
        content[field.key] = matched;
        if (field.customKey && custom.length > 0) content[field.customKey] = custom.join(", ");
        continue;
      }
      if (field.choices) {
        const choice = field.choices.find(
          (item) => item.label === trimmed || item.value === trimmed,
        );
        if (choice) {
          content[field.key] = choice.value;
        } else if (field.customKey) {
          content[field.customKey] = trimmed;
        } else {
          content[field.key] = trimmed;
        }
        continue;
      }
      content[field.key] = raw;
    }
    return Object.keys(content).length > 0 ? content : undefined;
  };

  return {
    ...(message ? { title: message } : {}),
    prompt: message || fields.map((field) => field.question.question).join("\n"),
    questions: fields.map((field) => field.question),
    buildContent,
  };
}
