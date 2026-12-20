import { EFFORT_LEVELS, type Effort } from "../shared/types";

export type Backend = "claude-code" | "codex";
export interface SelectableModel {
  id: string;
  name: string;
  provider: string;
  agentBackend: Backend;
  reasoning: boolean;
  effortLevels: Effort[];
  contextWindow?: number;
}

function model(backend: Backend, id: string, label: unknown, levels: unknown, context?: unknown): SelectableModel {
  const effortLevels = EFFORT_LEVELS.filter(e => Array.isArray(levels) && levels.includes(e));
  return { id, name: typeof label === "string" && label ? label : id,
    provider: backend === "codex" ? "OpenAI" : "Claude Code CLI", agentBackend: backend,
    reasoning: effortLevels.length > 0, effortLevels,
    contextWindow: typeof context === "number" && Number.isSafeInteger(context) && context > 0 ? context : undefined };
}

function safeId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9][a-z0-9._:/-]{0,160}$/i.test(id);
}

const CLAUDE_ALIASES = new Set(["default", "sonnet", "opus", "haiku", "opusplan", "best"]);
const CLAUDE_CONTEXT_SUFFIX = "[1m]";

function claudeContextBase(id: unknown): id is string {
  return safeId(id) && (/^claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id) || CLAUDE_ALIASES.has(id));
}

function claudeExtendedContextId(id: unknown): id is `${string}${typeof CLAUDE_CONTEXT_SUFFIX}` {
  if (typeof id !== "string" || !id.endsWith(CLAUDE_CONTEXT_SUFFIX)) return false;
  return claudeContextBase(id.slice(0, -CLAUDE_CONTEXT_SUFFIX.length));
}

export function codexModels(rows: unknown): SelectableModel[] {
  const models = new Map<string, SelectableModel>();
  if (Array.isArray(rows)) for (const row of rows) {
    if (!safeId(row?.slug) || (row.visibility && row.visibility !== "list")) continue;
    const levels = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.map((l: string | {effort?: string} | null) => typeof l === "string" ? l : l?.effort) : [];
    models.set(row.slug, model("codex", row.slug, row.display_name, levels, row.context_window));
  }
  return [...models.values()];
}

export function claudeModels(rows: unknown): SelectableModel[] {
  const models = new Map<string, SelectableModel>();
  if (Array.isArray(rows)) for (const row of rows) {
    let id: unknown = row?.resolvedModel || row?.value;
    if (claudeExtendedContextId(row?.value) && claudeContextBase(id)) id += CLAUDE_CONTEXT_SUFFIX;
    if (!claudeExtendedContextId(id) && !(safeId(id) && (id.startsWith("claude-") || CLAUDE_ALIASES.has(id)))) continue;
    const levels = row.supportsEffort === false ? [] : row.supportedEffortLevels ?? (row.supportsEffort ? ["low", "medium", "high"] : []);
    models.set(id, model("claude-code", id, row.displayName, levels, row.contextWindow));
  }
  return [...models.values()];
}

export function validEffort(selected: SelectableModel | undefined, level: unknown): Effort | null {
  return selected?.effortLevels.find(e => e === level) ?? null;
}

export function selectModel(models: SelectableModel[], id: string | null, knownBackend?: Backend): SelectableModel | undefined {
  if (claudeExtendedContextId(id)) {
    if (knownBackend === "codex") return undefined;
    return models.find(m => m.id === id && m.agentBackend === "claude-code") ?? model("claude-code", id, id, []);
  }
  if (!safeId(id)) return undefined;
  const isAlias = CLAUDE_ALIASES.has(id);
  const exact = models.find(m => m.id === id && (!isAlias || !knownBackend || m.agentBackend === knownBackend));
  if (isAlias && exact && !knownBackend && models.some(m => m.id === id && m.agentBackend !== exact.agentBackend)) return undefined;
  if (exact) return exact;
  const owner = id.startsWith("claude-") ? "claude-code" : /^(gpt-|codex|o[0-9])/.test(id) ? "codex" : knownBackend;
  return owner && model(owner, id, id === "codex" ? "Codex default" : id, []);
}
