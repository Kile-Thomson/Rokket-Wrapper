// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToWebviewMessage, FileAttachment, GsdState, ImageAttachment, WebviewToExtensionMessage } from "../../shared/types";

const image: ImageAttachment = { type: "image", data: "AA==", mimeType: "image/png" };
const file: FileAttachment = { type: "file", path: "/fixture/a.txt", name: "a.txt", extension: "txt" };
const postMessage = vi.fn<(msg: WebviewToExtensionMessage) => void>();

function input(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>("#promptInput")!;
}

function clickSend(): void {
  document.querySelector<HTMLButtonElement>("#sendBtn")!.click();
}

function pressEnter(): void {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function receive(message: ExtensionToWebviewMessage): void {
  window.dispatchEvent(new MessageEvent("message", { data: message }));
}

function prompts() {
  return postMessage.mock.calls.map(([msg]) => msg).filter((msg) => msg.type === "prompt" || msg.type === "steer");
}

function lastPromptId(): string {
  const prompt = prompts().at(-1);
  if (prompt?.type !== "prompt" || !prompt.promptId) throw new Error("Expected a correlated prompt");
  return prompt.promptId;
}

function newConversation(): string {
  document.querySelector<HTMLButtonElement>("#newConvoBtn")!.click();
  const reset = postMessage.mock.lastCall?.[0];
  if (reset?.type !== "new_conversation" || !reset.costEpoch) throw new Error("Expected a conversation reset epoch");
  return reset.costEpoch;
}

function expectDraft(text: string): void {
  expect(input().value).toBe(text);
  expect(document.querySelector("#fileChips")?.textContent).toContain("a.txt");
  expect(document.querySelector("#imagePreview img")).not.toBeNull();
}

const model = { id: "fixture", name: "Fixture", provider: "Codex" };
const newline = String.fromCharCode(10);

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  postMessage.mockClear();
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage, getState: () => ({ images: [image], files: [file] }), setState: vi.fn() }));
  await import("../index");
  expect(postMessage).toHaveBeenCalledWith({ type: "ready" });
});

afterEach(async () => {
  (await import("../message-handler")).cleanup();
  window.dispatchEvent(new Event("beforeunload"));
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("prompt blocking through the webview", () => {
  it("allows an immediate retry when the turn fails and the process stays running", async () => {
    const { state } = await import("../state");
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
    receive({ type: "process_status", status: "running" });
    input().value = "First prompt";
    clickSend();
    receive({ type: "prompt_accepted", promptId: lastPromptId() });
    receive({ type: "agent_start" });
    receive({ type: "error", message: "Unrelated warning" });
    expect(state.isStreaming).toBe(true);
    receive({ type: "error", message: "Claude Code reported a failed turn.", turnFailed: true });
    expect(state.isStreaming).toBe(false);
    expect(state.currentTurn).toBeNull();
    expect(state.processStatus).toBe("running");
    expect(document.body.textContent).toContain("Claude Code reported a failed turn.");
    input().value = "Try again";
    clickSend();
    expect(prompts().map(msg => msg.type)).toEqual(["prompt", "prompt"]);
    expect(postMessage).not.toHaveBeenCalledWith({ type: "interrupt" });
  });

  it("uses only fresh message_end and session_stats to calculate context and token deltas after New", async () => {
    const { state } = await import("../state");
    const { getLastMessageUsage } = await import("../message-handler");
    const messageEnd = (input: number, costEpoch?: string, output = 10) => receive({
      type: "message_end", costEpoch, message: { role: "assistant", content: [], usage: { input, output } },
    });
    const costs = (input: number, output: number, costEpoch: string) => receive({
      type: "cost_update", costEpoch, runId: "fixture", turnCost: 0, cumulativeCost: 0,
      tokens: { input, output, cacheRead: 0, cacheWrite: 0 },
    });
    receive({ type: "state", data: { model: { ...model, contextWindow: 1000 }, isStreaming: false, restoreActive: false } });
    messageEnd(80);
    expect(state.sessionStats.contextTokens).toBe(90);
    state.images = [];
    state.files = [];
    const costEpoch = newConversation();

    messageEnd(900);
    messageEnd(950, "previous-epoch");
    receive({ type: "session_stats", data: { contextWindow: 9000 } });
    receive({ type: "session_stats", costEpoch: "previous-epoch", data: { contextWindow: 9500 } });
    expect(state.sessionStats).toEqual({});
    receive({ type: "state", data: { model: { ...model, contextWindow: 1000 } } });
    receive({ type: "session_stats", costEpoch, data: { contextWindow: 2000 } });
    receive({ type: "agent_start", costEpoch });
    messageEnd(30, costEpoch);
    costs(30, 10, costEpoch);
    receive({ type: "agent_end", costEpoch, messages: [] });
    expect(state.sessionStats).toMatchObject({ contextWindow: 2000, contextTokens: 40, contextPercent: 2 });
    expect(getLastMessageUsage()).toMatchObject({ input: 30, output: 10 });

    receive({ type: "agent_start", costEpoch });
    messageEnd(50, costEpoch, 15);
    costs(50, 15, costEpoch);
    receive({ type: "agent_end", costEpoch, messages: [] });
    expect(state.sessionStats).toMatchObject({ contextTokens: 25, contextPercent: 1.25, tokens: { input: 50, output: 15 } });
    expect(getLastMessageUsage()).toMatchObject({ input: 20, output: 5 });
  });

  it("does not let stale lifecycle or tool packets alter the next turn after New", async () => {
    const { state } = await import("../state");
    receive({ type: "state", data: { model, isStreaming: false, restoreActive: false } });
    state.images = [];
    state.files = [];
    const costEpoch = newConversation();
    receive({ type: "agent_start" });
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");
    receive({ type: "agent_start", costEpoch });
    receive({ type: "tool_execution_start", costEpoch: "previous-epoch", toolCallId: "old", toolName: "Read", args: {} });
    receive({ type: "tool_execution_start", costEpoch, toolCallId: "new", toolName: "Read", args: {} });
    receive({ type: "tool_execution_end", costEpoch: "previous-epoch", toolCallId: "new", toolName: "Read", result: { content: [], details: {} }, isError: false });
    receive({ type: "agent_end", messages: [] });
    receive({ type: "process_status", costEpoch: "previous-epoch", status: "crashed" });
    receive({ type: "process_status", status: "crashed" });
    receive({ type: "process_exit", costEpoch: "previous-epoch", code: 1, signal: null });
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Stop (Esc)");
    expect(state.currentTurn?.toolCalls.has("old")).toBe(false);
    expect(state.currentTurn?.toolCalls.get("new")?.isRunning).toBe(true);
    expect(state.processStatus).toBe("running");

    receive({ type: "agent_end", costEpoch, messages: [] });
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");
  });

  it("cannot resurrect pending or offered rejected drafts after New", () => {
    receive({ type: "state", data: { model, isStreaming: false, restoreActive: false } });
    input().value = "old rejected draft";
    pressEnter();
    const rejected = lastPromptId();
    input().value = "old pending draft";
    receive({ type: "prompt_blocked", reason: "busy", promptId: rejected });
    const rejectedDraftButton = document.querySelector<HTMLButtonElement>("#rejectedDrafts button")!;
    expect(rejectedDraftButton).not.toBeNull();
    pressEnter();
    const pending = lastPromptId();
    newConversation();
    expect(document.querySelector("#rejectedDrafts button")).toBeNull();
    rejectedDraftButton.click();

    receive({ type: "prompt_blocked", reason: "model", promptId: pending });
    expect(input().value).toBe("");
    expect(document.querySelector("#imagePreview img")).toBeNull();
    expect(document.querySelector("#inputHint")?.textContent).not.toMatch(/choose a model/i);
    vi.advanceTimersByTime(500);
    input().value = "new conversation draft";
    pressEnter();
    expect(prompts()).toHaveLength(3);
  });

  it.each([true, false])("keeps the local draft when Telegram starts first: %s", (startsFirst) => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
    input().value = "  local draft  ";
    pressEnter();
    const promptId = lastPromptId();
    const startTelegram = () => {
      receive({ type: "telegram_user_message", text: "remote prompt" });
      receive({ type: "agent_start" });
    };
    if (startsFirst) startTelegram();
    receive({ type: "prompt_blocked", reason: "busy", promptId });
    if (!startsFirst) startTelegram();

    expectDraft("  local draft  ");
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(Array.from(document.querySelectorAll(".gsd-entry-user"), entry => entry.textContent)).toEqual([expect.stringContaining("remote prompt")]);
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Stop (Esc)");

    receive({ type: "agent_end", messages: [] });
    pressEnter();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toMatchObject({ type: "prompt", promptId: expect.any(String), images: [image] });
    expect(lastPromptId()).not.toBe(promptId);
  });

  it("does not let a Telegram completion acknowledge the local draft", () => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
    input().value = "local pending";
    pressEnter();
    const promptId = lastPromptId();
    receive({ type: "telegram_user_message", text: "remote prompt" });
    receive({ type: "agent_start" });
    receive({ type: "agent_end", messages: [] });
    receive({ type: "prompt_blocked", reason: "busy", promptId });

    expectDraft("local pending");
    expect(document.querySelector("#messagesContainer")?.textContent).not.toContain("local pending");
  });

  it("ignores a delayed rejection or acknowledgement while a newer prompt is pending", () => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
    input().value = "first";
    pressEnter();
    const first = lastPromptId();
    receive({ type: "prompt_accepted", promptId: first });
    receive({ type: "agent_start" });
    receive({ type: "agent_end", messages: [] });
    vi.advanceTimersByTime(500);
    input().value = "second";
    pressEnter();
    const second = lastPromptId();
    input().value = "new typing";
    receive({ type: "files_attached", paths: ["/fixture/new.txt"] });

    receive({ type: "prompt_accepted", promptId: first });
    receive({ type: "prompt_blocked", reason: "restore", promptId: first });
    expect(document.querySelector(".gsd-thinking-dots")).not.toBeNull();
    expect(document.querySelector("#inputHint")?.textContent).not.toMatch(/restore/i);
    expect(document.querySelector("#rejectedDrafts button")).toBeNull();

    receive({ type: "prompt_blocked", reason: "busy", promptId: second });
    expect(input().value).toBe("new typing");
    expect(document.querySelector("#fileChips")?.textContent).toContain("new.txt");
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(Array.from(document.querySelectorAll(".gsd-entry-user"), entry => entry.textContent)).toEqual([expect.stringContaining("first")]);
    document.querySelector<HTMLButtonElement>("#rejectedDrafts button")!.click();
    expect(input().value).toBe(["new typing", "", "second"].join(newline));
    expect(document.querySelector("#fileChips")?.textContent).toContain("new.txt");
  });

  it.each(["error", "process_exit", "agent_end"] as const)("can send again after accepted preparation ends via %s", (type) => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
    input().value = "failed launch";
    pressEnter();
    receive({ type: "prompt_accepted", promptId: lastPromptId() });
    expect(document.querySelector(".gsd-thinking-dots")).not.toBeNull();
    if (type === "error") receive({ type, message: "Fixture failure" });
    else if (type === "process_exit") receive({ type, code: 1, signal: null });
    else receive({ type, messages: [] });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");
    input().value = "retry promptly";
    pressEnter();
    expect(prompts()).toHaveLength(2);
  });

  it("holds a newer draft through accepted launch preparation", () => {
    receive({ type: "state", data: { model, isStreaming: false, restoreActive: false } });
    input().value = "launching prompt";
    pressEnter();
    receive({ type: "prompt_accepted", promptId: lastPromptId() });
    receive({ type: "process_status", status: "starting" });
    receive({ type: "process_status", status: "running" });
    vi.advanceTimersByTime(500);
    input().value = "new draft";
    pressEnter();
    expect(prompts()).toHaveLength(1);
    expect(input().value).toBe("new draft");
    receive({ type: "process_exit", code: 1, signal: null });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    pressEnter();
    expect(prompts()).toHaveLength(2);
  });

  it("ignores untagged stale errors while an admitted prompt prepares after New", async () => {
    const { state } = await import("../state");
    receive({ type: "state", data: { model, isStreaming: false, restoreActive: false } });
    state.images = [];
    state.files = [];
    const costEpoch = newConversation();
    input().value = "admitted new prompt";
    pressEnter();
    receive({ type: "prompt_accepted", promptId: lastPromptId() });
    receive({ type: "error", message: "stale error" });
    expect(document.querySelector(".gsd-thinking-dots")).not.toBeNull();
    expect(document.querySelector("#messagesContainer")?.textContent).not.toContain("stale error");
    receive({ type: "process_exit", costEpoch, code: 1, signal: null });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
  });

  it("clears the streaming spinner when the provider exits before producing output", () => {
    receive({ type: "state", data: { model, isStreaming: false, restoreActive: false } });
    input().value = "launching prompt";
    pressEnter();
    receive({ type: "prompt_accepted", promptId: lastPromptId() });
    receive({ type: "agent_start" });
    expect(document.querySelector(".gsd-thinking-dots")).not.toBeNull();
    receive({ type: "process_exit", code: 1, signal: null });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(document.querySelector(".gsd-entry-assistant.streaming")).toBeNull();
  });

  it.each([["Send", clickSend], ["Enter", pressEnter]] as const)("keeps text and attachments when %s needs a model selection", (_name, send) => {
    receive({ type: "state", data: { model: null, isStreaming: false, promptBlock: "model" } });
    input().value = "  unsent draft  ";
    send();

    expect(prompts()).toEqual([]);
    expectDraft("  unsent draft  ");
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(document.querySelector("#inputHint")?.textContent).toMatch(/choose a model/i);
  });

  it("holds an early Send through unrelated state updates and never resends on readiness", () => {
    receive({ type: "config", theme: "forge", useCtrlEnterToSend: false });
    receive({ type: "state", data: { telegramSyncActive: true } });
    input().value = "early draft";
    clickSend();
    expect(prompts()).toEqual([]);
    expectDraft("early draft");
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();

    receive({ type: "state", data: { model, isStreaming: false, thinkingLevel: "off" } });
    expect(prompts()).toEqual([]);
    pressEnter();
    expect(prompts()).toEqual([{ type: "prompt", promptId: expect.any(String), message: `[Attached file: \`/fixture/a.txt\`]${newline}early draft`, images: [image] }]);
  });

  it("keeps a restore block on partial state and clears it on explicit null", () => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: "restore" } });
    receive({ type: "state", data: { telegramSyncActive: true, model, thinkingLevel: "high" } });
    input().value = "after restore";
    clickSend();
    expect(prompts()).toEqual([]);
    expectDraft("after restore");
    expect(document.querySelector("#inputHint")?.textContent).toMatch(/retry.*history.*new conversation/i);
    expect(document.querySelector("#thinkingBadge")?.textContent).toContain("high");

    receive({ type: "state", data: { promptBlock: null } });
    expect(prompts()).toEqual([]);
    pressEnter();
    expect(prompts()).toHaveLength(1);
    expect(input().value).toBe("");
  });

  it("keeps dashboard actions usable while prompts are blocked", () => {
    receive({ type: "state", data: { promptBlock: "restore" } });
    input().value = "/gsd status";
    clickSend();
    expect(postMessage).toHaveBeenCalledWith({ type: "get_dashboard" });
    expect(prompts()).toEqual([]);
    expect(document.querySelector("#imagePreview img")).not.toBeNull();
    expect(document.querySelector("#fileChips")?.textContent).toContain("a.txt");
  });

  it.each(["model", "restore"] as const)("rolls an optimistic send back on a %s rejection", (reason) => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null } });
    input().value = "  optimistic draft  ";
    clickSend();
    expect(prompts()).toHaveLength(1);
    expect(input().value).toBe("");
    expect(document.querySelector(".gsd-thinking-dots")).not.toBeNull();

    receive({ type: "state", data: { promptBlock: reason } });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    receive({ type: "prompt_blocked", reason });
    expectDraft("  optimistic draft  ");
    expect(document.querySelector(".gsd-entry-user")).toBeNull();
    expect(document.querySelector(".gsd-entry-assistant.streaming")).toBeNull();
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");

    receive({ type: "state", data: { promptBlock: null } });
    expect(prompts()).toHaveLength(1);
    clickSend();
    const first = prompts()[0];
    expect(prompts()).toEqual([first, { ...first, promptId: expect.any(String) }]);
    expect(prompts()[1]).not.toEqual(first);
    expect(input().value).toBe("");
  });

  it("does not overwrite a newer draft when a rejection arrives without a preceding state update", () => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null } });
    input().value = "old draft";
    clickSend();
    input().value = "new draft";
    vi.advanceTimersByTime(500);
    clickSend();
    expect(prompts()).toHaveLength(1);
    receive({ type: "prompt_blocked", reason: "restore" });

    expect(input().value).toBe("new draft");
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    expect(document.querySelector("#fileChips")?.textContent).not.toContain("a.txt");
    clickSend();
    expect(prompts()).toHaveLength(1);

    document.querySelector<HTMLButtonElement>("#rejectedDrafts button")!.click();
    expectDraft(["new draft", "", "old draft"].join(newline));
    expect(prompts()).toHaveLength(1);
  });

  it("keeps Stop usable while a restore is streaming", () => {
    receive({ type: "state", data: { promptBlock: "restore", isStreaming: true } });
    input().value = "stop without losing my draft";
    pressEnter();
    clickSend();
    expect(postMessage).toHaveBeenCalledWith({ type: "interrupt" });
    expect(prompts()).toEqual([]);
    expectDraft("stop without losing my draft");
  });

  it.each(["ready", "session_switched"] as const)("stops restore setup from %s and retains it across partial updates", (source) => {
    const restore: GsdState = {
      model, promptBlock: "restore", restoreActive: true, isStreaming: false,
      thinkingLevel: "off", isCompacting: false, sessionFile: null, sessionId: "fixture", messageCount: 0, autoCompactionEnabled: false,
    };
    if (source === "ready") receive({ type: "state", data: restore });
    else receive({ type: "session_switched", state: restore, messages: [] });
    input().value = "keep draft while restoring";
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Stop (Esc)");

    receive({ type: "state", data: { telegramSyncActive: true, isStreaming: false } });
    expect(document.querySelector("#inputHint")?.textContent).toMatch(/esc to stop/i);
    pressEnter();
    if (source === "ready") clickSend();
    else input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(postMessage.mock.calls.filter(([msg]) => msg.type === "interrupt")).toEqual([[{ type: "interrupt" }]]);
    expect(prompts()).toEqual([]);

    receive({ type: "state", data: { restoreActive: false } });
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");
    expect(document.querySelector("#inputHint")?.textContent).toMatch(/retry.*history.*new conversation/i);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(postMessage.mock.calls.filter(([msg]) => msg.type === "interrupt")).toHaveLength(1);
    expectDraft("keep draft while restoring");
  });

  it("hides Stop on explicit restore failure before the streaming terminal packet", () => {
    receive({ type: "state", data: { model, promptBlock: "restore", restoreActive: true, isStreaming: false } });
    receive({ type: "agent_start" });
    receive({ type: "state", data: { restoreActive: false } });
    expect(document.querySelector("#sendBtn")?.getAttribute("title")).toBe("Send");
    expect(document.querySelector("#inputHint")?.textContent).toMatch(/retry.*history.*new conversation/i);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(postMessage).not.toHaveBeenCalledWith({ type: "interrupt" });
  });

  it("allows a fresh prompt after New supersedes an optimistic send", () => {
    receive({ type: "state", data: { model, isStreaming: false, promptBlock: null } });
    input().value = "old conversation";
    clickSend();
    document.querySelector<HTMLButtonElement>("#newConvoBtn")!.click();
    expect(postMessage.mock.calls.slice(-2).map(([msg]) => msg.type)).toEqual(["interrupt", "new_conversation"]);
    expect(postMessage).toHaveBeenCalledWith({ type: "new_conversation", costEpoch: expect.any(String) });
    expect(document.querySelector(".gsd-thinking-dots")).toBeNull();
    input().value = "new conversation";
    clickSend();
    expect(prompts()).toHaveLength(1);

    receive({ type: "agent_end", messages: [] });
    vi.advanceTimersByTime(500);
    clickSend();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toEqual({ type: "prompt", promptId: expect.any(String), message: "new conversation", images: undefined });
  });
});
