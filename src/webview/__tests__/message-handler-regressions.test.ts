// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AvailableModelInfo, ExtensionToWebviewMessage, WebviewToExtensionMessage } from "../../shared/types";
import * as keyboard from "../keyboard";
import * as messageHandler from "../message-handler";
import { state } from "../state";
import * as thinkingPicker from "../thinking-picker";

vi.mock("../renderer", () => ({ resetStreamingState: vi.fn(), clearMessages: vi.fn() }));
vi.mock("../session-history", () => ({ hide: vi.fn(), setCurrentSessionId: vi.fn(), clearSwitching: vi.fn() }));
vi.mock("../model-picker", () => ({ hide: vi.fn(), isVisible: () => false }));

function sendMessage(data: ExtensionToWebviewMessage): void {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

function sendCost(input: number, cost: number, costEpoch?: string): void {
  sendMessage({
    type: "cost_update",
    runId: "same-panel",
    turnCost: cost,
    cumulativeCost: cost,
    tokens: { input, output: input / 2, cacheRead: input / 5, cacheWrite: input / 10 },
    ...(costEpoch === undefined ? {} : { costEpoch }),
  });
}

function mountWebview() {
  const newConvoBtn = document.createElement("button");
  const shared = {
    vscode: { postMessage: vi.fn<(msg: WebviewToExtensionMessage) => void>() },
    messagesContainer: document.createElement("div"),
    welcomeScreen: document.createElement("div"),
    promptInput: document.createElement("textarea"),
    updateAllUI: vi.fn(),
    autoResize: vi.fn(),
  };
  messageHandler.init({
    ...shared,
    updateHeaderUI: vi.fn(),
    updateFooterUI: vi.fn(),
    updateInputUI: vi.fn(),
    updateOverlayIndicators: vi.fn(),
    updateWorkflowBadge: vi.fn(),
    handleModelRouted: vi.fn(),
  });
  return { ...shared, newConvoBtn };
}

describe("webview cost epochs", () => {
  let view: ReturnType<typeof mountWebview>;

  beforeEach(() => {
    state.sessionStats = {};
    delete state.costEpoch;
    view = mountWebview();
  });

  afterEach(() => {
    messageHandler.cleanup();
  });

  it("keeps the token baseline when a failed turn reports only cost", () => {
    sendCost(100, 1);
    sendMessage({
      type: "cost_update", runId: "same-panel", cumulativeCost: 1.5, turnCost: 0.5,
      usageUnavailable: true, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(state.sessionStats).toEqual({
      cost: 1.5, tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, total: 180 },
    });
    expect(messageHandler.getLastMessageUsage()).toEqual({ cost: { total: 0.5 } });
    sendCost(120, 2);
    expect(messageHandler.getLastMessageUsage()).toMatchObject({
      input: 20, output: 10, cacheRead: 4, cacheWrite: 2, cost: { total: 0.5 },
    });
  });

  it("accepts untagged and tagged cost packets before a local reset", () => {
    sendCost(100, 1);
    expect(state.sessionStats).toEqual({
      cost: 1, tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, total: 180 },
    });
    sendCost(200, 2, "existing-host-epoch");
    expect(state.sessionStats).toEqual({
      cost: 2, tokens: { input: 200, output: 100, cacheRead: 40, cacheWrite: 20, total: 360 },
    });
  });

  it("ignores delayed cost packets across repeated New clicks and history restores", () => {
    keyboard.init({
      ...view,
      sendBtn: document.createElement("button"),
      headerVersion: document.createElement("span"),
      compactBtn: document.createElement("button"),
      exportBtn: document.createElement("button"),
      attachBtn: document.createElement("button"),
      thinkingBadge: document.createElement("button"),
      sendMessage: vi.fn(),
    });
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    sendCost(1000, 10);
    view.newConvoBtn.click();
    sendCost(2000, 20);
    expect(state.sessionStats).toEqual({});
    const first = view.vscode.postMessage.mock.lastCall?.[0];
    expect(first).toEqual({ type: "new_conversation", costEpoch: expect.stringMatching(uuid) });
    if (first?.type !== "new_conversation") throw new Error("Expected first reset");
    sendCost(100, 1, first.costEpoch);
    expect(messageHandler.getLastMessageUsage()).toMatchObject({
      input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: { total: 1 },
    });

    view.newConvoBtn.click();
    const second = view.vscode.postMessage.mock.lastCall?.[0];
    expect(second).toEqual({ type: "new_conversation", costEpoch: expect.stringMatching(uuid) });
    if (second?.type !== "new_conversation") throw new Error("Expected second reset");
    expect(second.costEpoch).not.toBe(first.costEpoch);
    sendCost(3000, 30, first.costEpoch);
    expect(state.sessionStats).toEqual({});
    sendCost(20, 2, second.costEpoch);
    expect(messageHandler.getLastMessageUsage()).toMatchObject({
      input: 20, output: 10, cacheRead: 4, cacheWrite: 2, cost: { total: 2 },
    });
    sendCost(4000, 40, first.costEpoch);
    sendCost(5000, 50);
    expect(state.sessionStats).toEqual({
      cost: 2, tokens: { input: 20, output: 10, cacheRead: 4, cacheWrite: 2, total: 36 },
    });
    sendCost(50, 3, second.costEpoch);
    expect(state.sessionStats).toEqual({
      cost: 3, tokens: { input: 50, output: 25, cacheRead: 10, cacheWrite: 5, total: 90 },
    });
    expect(messageHandler.getLastMessageUsage()).toMatchObject({
      input: 30, output: 15, cacheRead: 6, cacheWrite: 3, cost: { total: 1 },
    });

    sendMessage({
      type: "session_switched",
      state: {
        model: null, thinkingLevel: "off", isStreaming: false, isCompacting: false,
        sessionFile: null, sessionId: null, messageCount: 0, autoCompactionEnabled: false,
      },
      messages: [],
    });
    sendCost(6000, 60, first.costEpoch);
    sendCost(7000, 70);
    expect(state.sessionStats).toEqual({});
    sendCost(10, 1, second.costEpoch);
    expect(state.sessionStats).toEqual({
      cost: 1, tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 },
    });
    expect(messageHandler.getLastMessageUsage()).toMatchObject({
      input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 1 },
    });
  });
});

describe("webview effort catalog refresh", () => {
  const model = { id: "reasoning-model", name: "Reasoning Model", provider: "openai" };
  const catalogRow: AvailableModelInfo = { ...model, reasoning: true, effortLevels: ["high", "xhigh"] };
  let view: ReturnType<typeof mountWebview>;
  let badge: HTMLButtonElement;
  let picker: HTMLDivElement;

  function visibleLevels(): (string | undefined)[] {
    return Array.from(picker.querySelectorAll<HTMLElement>("[data-level]"), option => option.dataset.level);
  }

  beforeEach(() => {
    state.model = model;
    state.thinkingLevel = "high";
    state.availableModels = [];
    state.modelsLoaded = false;
    view = mountWebview();
    badge = document.createElement("button");
    picker = document.createElement("div");
    picker.classList.add("gsd-hidden");
    thinkingPicker.init({ pickerEl: picker, thinkingBadge: badge, vscode: view.vscode, onThinkingChanged: vi.fn() });
    sendMessage({ type: "available_models", models: [catalogRow] });
  });

  afterEach(() => {
    thinkingPicker.hide();
    messageHandler.cleanup();
  });

  it.each<{ label: string; models: AvailableModelInfo[] }>([
    { label: "selected model removed", models: [{ ...catalogRow, provider: "anthropic" }] },
    { label: "empty catalog", models: [] },
    { label: "reasoning withdrawn", models: [{ ...catalogRow, reasoning: false }] },
    { label: "all effort levels withdrawn", models: [{ ...catalogRow, effortLevels: [] }] },
  ])("closes and stays closed after $label", ({ models }) => {
    badge.click();
    expect(visibleLevels()).toEqual(["off", "high", "xhigh"]);

    sendMessage({ type: "available_models", models });
    expect(picker.classList.contains("gsd-hidden")).toBe(true);
    expect(visibleLevels()).toEqual([]);

    badge.click();
    expect(picker.classList.contains("gsd-hidden")).toBe(true);
    expect(visibleLevels()).toEqual([]);
  });

  it("removes a withdrawn level from an open picker without removing valid choices", () => {
    badge.click();
    expect(visibleLevels()).toEqual(["off", "high", "xhigh"]);

    sendMessage({ type: "available_models", models: [{ ...catalogRow, effortLevels: ["xhigh"] }] });
    expect(visibleLevels()).toEqual(["off", "xhigh"]);
    expect(picker.querySelector('[data-level="xhigh"]')?.getAttribute("aria-selected")).toBe("false");
    picker.querySelector<HTMLElement>('[data-level="xhigh"]')?.click();
    expect(view.vscode.postMessage).toHaveBeenLastCalledWith({ type: "set_thinking_level", level: "xhigh" });
  });

  it("retains conservative effort choices for a matching legacy reasoning row", () => {
    sendMessage({ type: "available_models", models: [{ ...model, reasoning: true }] });
    badge.click();
    expect(visibleLevels()).toEqual(["off", "low", "medium", "high"]);
  });
});