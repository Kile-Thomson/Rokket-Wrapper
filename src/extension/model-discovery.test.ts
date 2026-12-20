import { it, expect, vi } from "vitest";
import { discoverModels } from "./model-discovery";

it("reads Claude initialization after hooks and refreshes Codex without a disk cache", async () => {
  const probe = vi.fn(async (bin: string) => bin === "custom-claude" ? [
    JSON.stringify({type: "system", subtype: "hook_started"}),
    JSON.stringify({type: "control_response", response: {request_id: "models", response: {
      models: [{value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5"}]}}}),
  ].join("\n") : JSON.stringify({models: [{slug: "gpt-6-luna", visibility: "list"}]}));
  const models = await discoverModels("custom-claude", "custom-codex", probe, async () => "");
  expect(models.map(m => m.id)).toEqual(["claude-sonnet-5-5", "gpt-6-luna"]);
  expect(probe).toHaveBeenCalledWith("custom-codex", ["debug", "models"]);
});

it("uses discovered Claude aliases when the CLI does not resolve model names", async () => {
  const probe = async (bin: string) => bin === "claude" ? JSON.stringify({
    type: "control_response", response: { request_id: "models", response: { models: [
      { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["medium", "xhigh", "invalid"] },
      { value: "opus", resolvedModel: "", displayName: "Opus", supportsEffort: false, supportedEffortLevels: ["max"] },
      { value: "haiku", displayName: "Haiku" },
      { value: "unlisted" }, { value: "--config" }, { value: "sonnet\n" },
      { value: "tool/sonnet" }, { value: "gpt-6" }, { value: 123 }, null,
    ] } },
  }) : JSON.stringify({ models: [{ slug: "gpt-6-luna" }] });
  const models = await discoverModels("claude", "codex", probe, async () => "");
  expect(models.map(m => m.id)).toEqual(["sonnet", "opus", "haiku", "gpt-6-luna"]);
  expect(models[0]).toMatchObject({ name: "Sonnet", effortLevels: ["medium", "xhigh"] });
  expect(models[1]).toMatchObject({ name: "Opus", effortLevels: [] });
});

it("keeps usable choices after a timeout or a malformed catalog", async () => {
  const models = await discoverModels("claude", "codex", async () => "", async () =>
    JSON.stringify({models: [{slug: "gpt-6.2-sol", context_window: 500000}]}));
  expect(models.some(m => m.agentBackend === "claude-code")).toBe(true);
  expect(models.find(m => m.agentBackend === "codex")?.contextWindow).toBe(500000);
  const offline = await discoverModels("claude", "codex", async () => "", async () => "invalid");
  expect(offline.find(m => m.agentBackend === "codex")?.id).toBe("codex");
});
