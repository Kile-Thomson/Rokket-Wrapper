import { it, expect } from "vitest";
import { codexModels, claudeModels, selectModel, validEffort } from "./model-catalog";

const codex = { slug: "gpt-6.3-astra", display_name: "Astra", visibility: "list", context_window: 272000,
  supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }, { effort: "max" }, { effort: "persistent" }] };

it("reads visible Codex models and preserves their context and exact effort choices", () => {
  const rows = codexModels([null, { ...codex, visibility: "hide" }, { slug: "--config" }, codex, codex]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: codex.slug, name: "Astra", contextWindow: 272000,
    effortLevels: ["low", "xhigh", "max", "persistent"], agentBackend: "codex" });
  expect(validEffort(rows[0], "xhigh")).toBe("xhigh");
  expect(validEffort(rows[0], "ultra")).toBeNull();
});

it("deduplicates Claude aliases and keeps models with no effort control", () => {
  const opus = { resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true,
    supportedEffortLevels: ["medium", "xhigh", "max"] };
  const rows = claudeModels([{ ...opus, value: "default" }, { ...opus, value: "opus" },
    { value: "claude-haiku-4-5-20251001" }]);
  expect(rows.map(m => m.id)).toEqual([opus.resolvedModel, "claude-haiku-4-5-20251001"]);
  expect(validEffort(rows[0], "max")).toBe("max");
  expect(validEffort(rows[1], "high")).toBeNull();
});

it("keeps the chosen backend across cold start and catalog changes", () => {
  const models = [...claudeModels([{value: "claude-sonnet-5"}]), ...codexModels([codex])];
  expect(selectModel(models, "claude-sonnet-5", "codex")?.agentBackend).toBe("claude-code");
  expect(selectModel(models, "o4-mini", "claude-code")).toMatchObject({ id: "o4-mini", agentBackend: "codex" });
  expect(selectModel(models, null, "codex")).toBeUndefined();
  expect(selectModel(models.slice(0, 1), codex.slug, "claude-code")?.agentBackend).toBe("codex");
  expect(selectModel(models, "claude-opus-4-6", "codex")).toMatchObject({ id: "claude-opus-4-6", agentBackend: "claude-code" });
  expect(selectModel(models, "custom/model-v1", "codex")).toMatchObject({ id: "custom/model-v1", agentBackend: "codex" });
});

it("restores the saved Codex default with or without discovery", () => {
  const fallback = codexModels([{ slug: "codex", display_name: "Codex default" }]);
  const recovered = codexModels([codex]);

  for (const catalog of [fallback, recovered]) {
    expect(selectModel(catalog, "codex", "claude-code")).toMatchObject({
      id: "codex", name: "Codex default", agentBackend: "codex", effortLevels: [],
    });
  }
});

it("does not infer ownership for an unlisted legacy custom model", () => {
  const id = "team/legacy-model";
  expect(selectModel([], id)).toBeUndefined();
  expect(selectModel(codexModels([{ slug: id }]), id)?.agentBackend).toBe("codex");
  expect(selectModel([], id, "codex")?.agentBackend).toBe("codex");
});

it.each(["--config", "claude sonnet", "o4-mini\n", "a".repeat(162)])("rejects malformed saved IDs (%j)", id => {
  expect(selectModel(codexModels([codex]), id, "codex")).toBeUndefined();
});
