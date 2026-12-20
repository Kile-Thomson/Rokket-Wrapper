// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToWebviewMessage, GsdState, SessionListItem, WebviewToExtensionMessage } from "../../shared/types";

const postMessage = vi.fn<(message: WebviewToExtensionMessage) => void>();
const model = { id: "fixture", name: "Fixture", provider: "Codex" };
const saved: SessionListItem = {
  id: "saved-chat", path: "saved-chat", name: "Saved chat", firstMessage: "Fixture message", messageCount: 1,
  created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z",
};
const other: SessionListItem = { ...saved, id: "other-chat", path: "other-chat", name: "Other chat" };
const restore: GsdState = {
  model, isStreaming: false, isCompacting: false, thinkingLevel: "off", sessionFile: null,
  sessionId: saved.id, messageCount: 1, autoCompactionEnabled: false, promptBlock: "restore", restoreActive: true,
};

function receive(message: ExtensionToWebviewMessage): void {
  window.dispatchEvent(new MessageEvent("message", { data: message }));
}

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const result = document.querySelector<T>(selector);
  if (!result) throw new Error(`Missing element: ${selector}`);
  return result;
}

function openHistory(): void {
  const historyButton = element("#historyBtn");
  historyButton.focus();
  historyButton.click();
  expect(postMessage).toHaveBeenLastCalledWith({ type: "get_session_list" });
  receive({ type: "session_list", sessions: [saved, other] });
  expect(document.activeElement).toBe(element("#sessionSearchInput"));
}

function press(key: string): void {
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function switchRequests() {
  return postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "switch_session");
}

function interrupts() {
  return postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "interrupt");
}

function beginRestore(): void {
  openHistory();
  element(".gsd-session-history-item").click();
  expect(switchRequests()).toEqual([{ type: "switch_session", path: saved.path }]);
  receive({ type: "state", data: { promptBlock: "restore", restoreActive: true } });
}

function sessionSwitched(): void {
  receive({ type: "session_switched", state: restore, messages: [] });
  expect(element("#sessionHistory").classList.contains("gsd-hidden")).toBe(true);
  expect(document.activeElement).toBe(element("#historyBtn"));
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  postMessage.mockClear();
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage, getState: () => ({}), setState: vi.fn() }));
  await import("../index");
  receive({ type: "state", data: { model, isStreaming: false, promptBlock: null, restoreActive: false } });
});

afterEach(async () => {
  (await import("../message-handler")).cleanup();
  window.dispatchEvent(new Event("beforeunload"));
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("History restore keyboard controls", () => {
  it("interrupts once from the History search while restore starts", () => {
    beginRestore();
    expect(document.activeElement).toBe(element("#sessionSearchInput"));
    press("Escape");
    expect(interrupts()).toEqual([{ type: "interrupt" }]);
  });

  it("interrupts once from the History button after session_switched", () => {
    beginRestore();
    sessionSwitched();
    press("Escape");
    expect(interrupts()).toEqual([{ type: "interrupt" }]);
  });

  it("interrupts once if the prompt is focused during restore", () => {
    beginRestore();
    sessionSwitched();
    element("#promptInput").focus();
    press("Escape");
    expect(interrupts()).toEqual([{ type: "interrupt" }]);
  });

  it("closes idle History without interrupting", () => {
    openHistory();
    press("Escape");
    expect(element("#sessionHistory").classList.contains("gsd-hidden")).toBe(true);
    expect(document.activeElement).toBe(element("#historyBtn"));
    expect(interrupts()).toEqual([]);
  });

  it("closes the model picker without interrupting a restore", () => {
    beginRestore();
    sessionSwitched();
    receive({ type: "available_models", models: [model] });
    const button = element("#modelPickerBtn");
    button.focus();
    button.click();
    expect(element("#modelPicker").classList.contains("gsd-hidden")).toBe(false);
    element("#modelPickerClose").focus();
    press("Escape");
    expect(element("#modelPicker").classList.contains("gsd-hidden")).toBe(true);
    expect(interrupts()).toEqual([]);
  });

  it("keeps Stop usable before agent_start", () => {
    beginRestore();
    sessionSwitched();
    const stop = element("#sendBtn");
    expect(stop.title).toBe("Stop (Esc)");
    stop.click();
    expect(interrupts()).toEqual([{ type: "interrupt" }]);
  });
});

describe("History restore retry", () => {
  it.each([
    ["cancelled", () => element("#sendBtn").click(), () => element(`[data-session-id="${saved.id}"]`).click()],
    ["failed", () => {}, () => { press("ArrowDown"); press("Enter"); }],
  ] as const)("can reopen the same %s restore", (_outcome, finish, retry) => {
    beginRestore();
    sessionSwitched();
    finish();
    receive({ type: "state", data: { promptBlock: "restore", restoreActive: false } });
    openHistory();
    retry();
    expect(switchRequests()).toEqual([
      { type: "switch_session", path: saved.path },
      { type: "switch_session", path: saved.path },
    ]);
  });

  it("dispatches a keyboard selection once even before host acknowledgement", () => {
    openHistory();
    press("ArrowDown");
    press("Enter");
    expect(switchRequests()).toEqual([{ type: "switch_session", path: saved.path }]);
    press("Enter");
    expect(switchRequests()).toHaveLength(1);
  });

  it("rejects both mouse and keyboard selections during an active restore", () => {
    beginRestore();
    element(`[data-session-id="${other.id}"]`).click();
    press("ArrowDown");
    press("Enter");
    expect(switchRequests()).toHaveLength(1);
    sessionSwitched();
    openHistory();
    element(`[data-session-id="${other.id}"]`).click();
    press("ArrowDown");
    press("Enter");
    expect(switchRequests()).toHaveLength(1);
  });

  it("releases the row for retry if restore stops before History closes", () => {
    beginRestore();
    receive({ type: "state", data: { promptBlock: "restore", restoreActive: false } });
    const row = element(`[data-session-id="${saved.id}"]`);
    expect(row.classList.contains("switching")).toBe(false);
    row.click();
    expect(switchRequests()).toHaveLength(2);
  });

  it("keeps a successful restore current and does not restore it again on selection", () => {
    beginRestore();
    sessionSwitched();
    receive({ type: "state", data: { promptBlock: null, restoreActive: false } });
    openHistory();
    const row = element(`[data-session-id="${saved.id}"]`);
    expect(row.classList.contains("current")).toBe(true);
    expect(row.querySelector(".gsd-session-current-dot")).not.toBeNull();
    row.click();
    expect(element("#sessionHistory").classList.contains("gsd-hidden")).toBe(true);
    expect(switchRequests()).toHaveLength(1);
  });

  it("clears the previous current row when starting a new conversation", () => {
    beginRestore();
    sessionSwitched();
    receive({ type: "state", data: { promptBlock: null, restoreActive: false } });
    element("#newConvoBtn").click();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "new_conversation", costEpoch: expect.any(String) });
    openHistory();
    const row = element(`[data-session-id="${saved.id}"]`);
    expect(row.classList.contains("current")).toBe(false);
    row.click();
    expect(switchRequests()).toHaveLength(2);
  });
});
