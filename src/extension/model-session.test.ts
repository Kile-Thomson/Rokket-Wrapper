import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { RokketWrapperWebviewProvider } from "./webview-provider";
import { ClaudeCodeProvider } from "./provider/ClaudeCodeProvider";
import { CodexProvider } from "./provider/CodexProvider";
import { discoverModels } from "./model-discovery";
import { claudeModels, codexModels, type Backend } from "./model-catalog";
import { TelegramApi, type TelegramMessage } from "./telegram/api";

let preferredBackend: Backend;
const { inspect, spawn, resolveShellEnv, showInformationMessage, executeCommand } = vi.hoisted(() => ({
  inspect: vi.fn<(key: string) => { globalValue?: string; workspaceValue?: string; workspaceFolderValue?: string } | undefined>(),
  spawn: vi.fn<(command: string, args: string[], options: SpawnOptions) => FakeChild>(),
  resolveShellEnv: vi.fn<() => Promise<Record<string, string>>>(),
  showInformationMessage: vi.fn(),
  executeCommand: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("vscode", () => ({
  Uri: { joinPath: (_base: unknown, ...parts: string[]) => parts.join("/"), file: (fsPath: string) => ({ fsPath }) },
  commands: { executeCommand },
  env: { machineId: "test" },
  extensions: { getExtension: () => undefined },
  window: { showInformationMessage },
  workspace: { isTrusted: true, getConfiguration: () => ({
    inspect,
    get: (key: string, fallback: unknown) => {
      if (key === "agentProvider") return preferredBackend;
      if (key === "telegramGroupId") return -1001;
      const value = inspect(key);
      return value?.workspaceFolderValue ?? value?.workspaceValue ?? value?.globalValue ?? fallback;
    },
  }) },
}));
vi.mock("cross-spawn", () => ({ default: spawn }));
vi.mock("./cli-executable", async importOriginal => ({
  ...await importOriginal<typeof import("./cli-executable")>(),
  resolveCliExecutable: (command: string) => command,
}));
vi.mock("./shell-env", () => ({
  resolveShellEnv,
  mergeShellEnv: (env: NodeJS.ProcessEnv) => env,
  getKnownBinDirs: () => [],
}));
vi.mock("./workflow-fs-watcher", () => ({
  WorkflowFsWatcher: class {
    start() {}
    dispose() {}
    rebindWebview() {}
    onProcessExit() {}
    onNewConversation() {}
  },
}));
vi.mock("./model-discovery", async () => {
  const { claudeModels, codexModels } = await import("./model-catalog");
  return { discoverModels: vi.fn(async () => [
    ...claudeModels([{value: "claude-sonnet-5", supportedEffortLevels: ["high", "xhigh", "max"]}]),
    ...codexModels([
      {slug: "gpt-6.3-astra", supported_reasoning_levels: ["low", "xhigh", "persistent"]},
      {slug: "gpt-6.3-other"},
    ]),
  ]) };
});

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
  input = "";

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => { this.input += chunk; });
  }

  json(event: object) {
    this.stdout.write(JSON.stringify(event) + "\n");
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function pausePreparation() {
  const entered = deferred<void>();
  const resume = deferred<Record<string, string>>();
  resolveShellEnv.mockImplementationOnce(() => {
    entered.resolve();
    return resume.promise;
  });
  return { entered: entered.promise, resume: () => resume.resolve({}) };
}

beforeEach(() => {
  preferredBackend = "codex";
  inspect.mockReset();
  spawn.mockReset().mockImplementation(() => new FakeChild());
  resolveShellEnv.mockReset().mockResolvedValue({});
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call in offline fixture"));
  showInformationMessage.mockClear();
  executeCommand.mockClear();
  vi.mocked(discoverModels).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  const fetch = vi.mocked(globalThis.fetch);
  const networkCalls = vi.isMockFunction(fetch) ? fetch.mock.calls.length : 0;
  vi.restoreAllMocks();
  expect(networkCalls).toBe(0);
});

it("allows a model switch after abort and ignores late events from the old provider", async () => {
  const { send, session } = panel("gpt-6.3-astra");
  await send("launch_gsd");
  const old = session.provider!;
  old.emit("agent_start");
  expect(session.isStreaming).toBe(true);
  await send("abort");
  expect(session.isStreaming).toBe(false);
  await send("set_model", {modelId: "claude-sonnet-5", provider: "Claude Code CLI"});
  old.emit("system_init", { model: "gpt-6.3-astra" });
  expect(session.activeModel).toBeNull();
  expect(session.selectedBackend).toBe("claude-code");
});

it("keeps an idle session on webview reinitialization", async () => {
  const { send, session } = panel("gpt-6.3-astra");
  await send("launch_gsd");
  const first = session.provider;
  await send("launch_gsd");
  expect(session.provider).toBe(first);
});

function panel(model?: string, settings = new Map<string, unknown>([
  ["rokketWrapper.lastModel", model], ["rokketWrapper.lastThinkingLevel", "persistent"],
])) {
  const globalState = { get: (key: string) => settings.get(key), update: (key: string, value: unknown) => settings.set(key, value) };
  const secrets = { get: async (key: string) => key === "gsd.telegramBotToken" ? "test-token" : undefined };
  const host = new RokketWrapperWebviewProvider({} as vscode.Uri, { globalState, secrets } as unknown as vscode.ExtensionContext,
    { appendLine: vi.fn(), dispose: vi.fn() } as unknown as vscode.OutputChannel);
  return { host, ...connectPanel(host, "test"), settings };
}

function connectPanel(host: RokketWrapperWebviewProvider, id: string) {
  const postMessage = vi.fn<(message: Record<string, unknown>) => Promise<boolean>>(async () => true);
  const webview = { postMessage } as unknown as vscode.Webview;
  const send = (type: string, data = {}) => host["handleWebviewMessage"](webview, id, { type, ...data });
  const session = host["getSession"](id);
  session.webview = webview;
  return { postMessage, send, session };
}

function resolveSidebar(host: RokketWrapperWebviewProvider) {
  const posts = vi.fn<(message: Record<string, unknown>) => Promise<boolean>>(async () => true);
  const handlers = new Set<(msg: Record<string, unknown>) => Promise<void>>();
  const disposal = new Set<() => void>();
  const webview = {
    html: "", asWebviewUri: (uri: string) => uri, postMessage: posts,
    onDidReceiveMessage: (callback: (msg: Record<string, unknown>) => Promise<void>) => {
      handlers.add(callback);
      return { dispose: () => handlers.delete(callback) };
    },
  };
  const view = {
    webview, onDidDispose: (callback: () => void) => {
      disposal.add(callback);
      return { dispose: () => disposal.delete(callback) };
    },
  };
  host.resolveWebviewView(view as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, {} as vscode.CancellationToken);
  return {
    id: /window\.GSD_SESSION_ID = "([^"]+)"/.exec(webview.html)?.[1],
    send: (type: string, data = {}) => Promise.all([...handlers].map(handle => handle({ type, ...data }))),
    dispose: () => { for (const dispose of disposal) dispose(); },
    handlers, posts,
  };
}

it("reuses a detached sidebar session and cost epoch after New Conversation", async () => {
  const { host } = panel("gpt-6.3-astra");
  const oldView = resolveSidebar(host);
  expect(oldView.id).toBeDefined();
  const sessionId = oldView.id!;
  const session = host["getSession"](sessionId);
  const costEpoch = "ca770085-a0f2-4e6c-9daa-f372240d2179";
  const cwd = `${process.cwd()}/fixture project`;
  await oldView.send("launch_gsd", { cwd });
  await oldView.send("new_conversation", { costEpoch });
  expect(session.provider).toBeNull();
  oldView.dispose();
  const nextView = resolveSidebar(host);
  expect(nextView.id).toBe(sessionId);
  expect(host["getSession"](sessionId)).toBe(session);
  expect(oldView.handlers.size).toBe(0);

  await nextView.send("ready");
  await nextView.send("prompt", { text: "Fresh sidebar turn" });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0][2].cwd).toBe(cwd);
  const child = spawn.mock.results[0].value;
  expect(child.input).toBe("Fresh sidebar turn");
  const lastView = resolveSidebar(host);
  nextView.dispose();
  expect(nextView.handlers.size).toBe(0);
  expect(lastView.handlers.size).toBe(1);
  expect(lastView.id).toBe(sessionId);
  expect(session.provider?.listenerCount("agent_end")).toBe(1);
  child.json({ type: "turn.completed", usage: { input_tokens: 3 } });
  expect(lastView.posts.mock.calls.map(([message]) => message).filter(message => message.type === "cost_update"))
    .toMatchObject([{ runId: sessionId, costEpoch, tokens: { input: 3 } }]);
  expect(nextView.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cost_update" }));
  lastView.dispose();
  expect(lastView.handlers.size).toBe(0);
  expect(host["webviewView"]).toBeUndefined();
  expect(session.webview).toBeNull();
});

it("replays retained sidebar text before catalog discovery and stays on the same CLI thread", async () => {
  const { host } = panel("gpt-6.3-astra");
  const first = resolveSidebar(host);
  await first.send("ready");
  await first.send("launch_gsd");
  await first.send("prompt", { text: "First prompt" });
  const settled = spawn.mock.results[0].value;
  settled.json({ type: "thread.started", thread_id: threadId });
  settled.json({ type: "item.completed", item: { type: "agent_message", text: "First reply" } });
  settled.json({ type: "turn.completed" });
  const session = host["getSession"](first.id!);
  const conversationId = session.conversationId;
  expect(conversationId).toBeTruthy();
  await first.send("prompt", { text: "Next prompt" });
  first.dispose();

  const active = spawn.mock.results[1].value;
  active.json({ type: "item.completed", item: { type: "agent_message", text: "Before ready" } });
  const discovery = deferred<Awaited<ReturnType<typeof discoverModels>>>();
  vi.mocked(discoverModels).mockReturnValueOnce(discovery.promise);
  inspect.mockImplementation(key => key === "codexPath" ? { globalValue: "fixture-codex" } : undefined);
  const second = resolveSidebar(host);
  const packets = () => second.posts.mock.calls.map(([packet]) => packet);
  const ready = second.send("ready");
  const launch = second.send("launch_gsd");
  const beforeDiscovery = packets();
  active.json({ type: "item.completed", item: { type: "agent_message", text: "During discovery" } });
  active.json({ type: "turn.completed" });
  discovery.resolve(codexModels([{ slug: "gpt-6.3-astra", supported_reasoning_levels: ["persistent"] }]));
  await Promise.all([ready, launch]);
  await second.send("ready");

  expect(beforeDiscovery).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "session_switched", state: expect.objectContaining({
      sessionId: conversationId, model: expect.objectContaining({ id: "gpt-6.3-astra" }), thinkingLevel: "persistent",
      isStreaming: true, promptBlock: null, restoreActive: false,
    }), messages: [
      expect.objectContaining({ role: "user", content: "First prompt" }),
      expect.objectContaining({ role: "assistant", content: "First reply" }),
      expect.objectContaining({ role: "user", content: "Next prompt" }),
    ] }),
    expect.objectContaining({ type: "agent_start" }),
    expect.objectContaining({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Before ready" } }),
  ]));
  expect(packets().filter(packet => ["session_switched", "agent_start", "message_update", "agent_end"].includes(String(packet.type)))
    .map(packet => packet.assistantMessageEvent ?? packet.type)).toEqual([
    "session_switched", "agent_start", { type: "text_delta", delta: "Before ready" },
    { type: "text_delta", delta: "During discovery" }, "agent_end",
  ]);
  await second.send("prompt", { text: "Follow up on the retained thread" });
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(spawn.mock.calls[2][1]).toContain(threadId);
  expect(spawn.mock.results[2].value.input).toBe("Follow up on the retained thread");
  expect(session.conversationId).toBe(conversationId);

  await second.send("new_conversation");
  second.dispose();
  const blank = resolveSidebar(host);
  await blank.send("ready");
  await blank.send("launch_gsd");
  expect(blank.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session_switched" }));
  expect(session.conversationId).toBeNull();
  expect(session.conversationMessages).toEqual([]);
  await blank.send("prompt", { text: "Independent thread" });
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(spawn.mock.calls[3][1]).not.toContain(threadId);
  expect(session.conversationId).not.toBe(conversationId);
  blank.dispose();
});

it("replays an admitted prompt if the sidebar changes before its provider starts", async () => {
  const { host } = panel("gpt-6.3-astra");
  const first = resolveSidebar(host);
  await first.send("ready");
  const entered = deferred<void>();
  const resume = deferred<void>();
  const start = CodexProvider.prototype.start;
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async function (this: CodexProvider, cwd) {
    entered.resolve();
    await resume.promise;
    await start.call(this, cwd);
  });
  const prompt = first.send("prompt", { text: "Admitted before launch", promptId: "fixture-prompt" });
  await entered.promise;
  expect(first.posts).toHaveBeenCalledWith({ type: "prompt_accepted", promptId: "fixture-prompt" });
  first.dispose();
  const replacement = resolveSidebar(host);
  await replacement.send("ready");
  const launch = replacement.send("launch_gsd");
  resume.resolve();
  await Promise.all([prompt, launch]);
  expect(replacement.posts).toHaveBeenCalledWith(expect.objectContaining({
    type: "session_switched", state: expect.objectContaining({ sessionId: expect.any(String), isStreaming: false }),
    messages: [expect.objectContaining({ role: "user", content: "Admitted before launch" })],
  }));
  expect(replacement.posts.mock.calls.filter(([packet]) => packet.type === "agent_start")).toHaveLength(1);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.results[0].value.input).toBe("Admitted before launch");
  replacement.dispose();
});

it("notifies the current sidebar when an in-flight launch finishes after reattachment", async () => {
  const { host } = panel("gpt-6.3-astra");
  const entered = deferred<void>();
  const resume = deferred<void>();
  const start = CodexProvider.prototype.start;
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async function (this: CodexProvider, cwd) {
    entered.resolve();
    await resume.promise;
    await start.call(this, cwd);
  });
  const first = resolveSidebar(host);
  const launch = first.send("launch_gsd");
  await entered.promise;
  first.dispose();
  const second = resolveSidebar(host);
  const secondLaunch = second.send("launch_gsd");
  resume.resolve();
  await Promise.all([launch, secondLaunch]);
  expect(first.posts).not.toHaveBeenCalledWith({ type: "process_status", status: "running" });
  expect(second.posts).toHaveBeenCalledWith({ type: "process_status", status: "running" });
  second.dispose();
});

it("reports an ambiguous model again on a reattached sidebar before accepting Send", async () => {
  const { host } = panel("team/legacy-model");
  const first = resolveSidebar(host);
  await first.send("ready");
  first.dispose();
  const second = resolveSidebar(host);
  expect(second.id).toBe(first.id);
  await second.send("ready");
  expect(second.posts).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: "model" }) }));
  await second.send("prompt", { text: "Draft on reattach" });
  expect(second.posts).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "model" });
  expect(spawn).not.toHaveBeenCalled();
  await second.send("set_model", { modelId: "gpt-6.3-astra", provider: "OpenAI" });
  await second.send("prompt", { text: "Send after choosing on reattach" });
  expect(spawn.mock.results[0].value.input).toBe("Send after choosing on reattach");
  second.dispose();
});

it("shows the saved Codex default after the live catalog returns", async () => {
  const { host, session, send } = panel("codex");
  await send("launch_gsd");
  expect(session.provider?.model).toBeNull();
  expect(host["modelInfo"](session)).toMatchObject({name: "Codex default", provider: "OpenAI"});
});

it.each(["codex", "claude-code"] as const)("restores an unlisted custom Codex model with preference %s", async preference => {
  preferredBackend = preference;
  const modelId = "team/custom-model";
  vi.mocked(discoverModels).mockResolvedValueOnce(codexModels([{ slug: modelId }]));
  const { send, settings } = panel();
  await send("set_model", { modelId, provider: "OpenAI" });
  expect(settings.get("rokketWrapper.lastModel")).toBe(modelId);

  const restored = panel(undefined, settings);
  await restored.send("prompt", { text: "Use the saved model" });
  expect(restored.session.selectedBackend).toBe("codex");
  expect(restored.session.provider).toBeInstanceOf(CodexProvider);
  expect(restored.host["modelInfo"](restored.session)).toMatchObject({ id: modelId, agentBackend: "codex" });
  const [command, args] = spawn.mock.calls[0];
  expect(command).toBe("codex");
  expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", modelId]);
});

it("keeps the legacy Codex CLI default when Claude is preferred", async () => {
  preferredBackend = "claude-code";
  const { send } = panel("codex");
  await send("prompt", { text: "Use the CLI default" });
  expect(spawn.mock.calls[0][0]).toBe("codex");
  expect(spawn.mock.calls[0][1]).not.toContain("--model");
});

it.each(["claude-team-model", "claude-team-model[1m]"])("passes a saved Claude selection unchanged to the CLI: %s", async modelId => {
  const resolvedModel = "claude-team-model";
  vi.mocked(discoverModels).mockResolvedValueOnce(claudeModels([{ value: modelId, resolvedModel }]));
  const { send, settings } = panel();
  await send("set_model", { modelId, provider: "Claude Code CLI" });
  const restored = panel(undefined, settings);
  await restored.send("prompt", { text: "Use the saved Claude model" });
  expect(restored.session.selectedBackend).toBe("claude-code");
  const [command, args] = spawn.mock.calls[0];
  expect(command).toBe("claude");
  expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", modelId]);
});

it.each(["claude-sonnet-5[1m]", "sonnet"])("preserves the explicit Claude row %s when init reports the canonical model", async modelId => {
  const models = claudeModels([
    { value: "claude-sonnet-5", supportedEffortLevels: ["low"] },
    { value: modelId, displayName: "Selected Claude row", supportedEffortLevels: ["xhigh"], contextWindow: 1_000_000 },
  ]);
  vi.mocked(discoverModels).mockResolvedValueOnce(models);
  const { send, session, postMessage } = panel();
  await send("set_model", { modelId, provider: "Claude Code CLI" });
  await send("set_thinking_level", { level: "xhigh" });
  await send("prompt", { text: "Use the explicit Claude model" });
  postMessage.mockClear();

  spawn.mock.results[0].value.json({ type: "system", subtype: "init", session_id: threadId, model: "claude-sonnet-5" });

  expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { model: models[1] } });
  expect(session.activeModel).toBe("claude-sonnet-5");
  expect(session.selectedModel).toBe(modelId);
  expect(session.provider?.effort).toBe("xhigh");
});

it("reports the initialized model when Claude has no explicit selection", async () => {
  preferredBackend = "claude-code";
  const { send, session, postMessage } = panel();
  await send("prompt", { text: "Use the auto-selected model" });
  spawn.mock.results[0].value.json({ type: "system", subtype: "init", session_id: threadId, model: "claude-sonnet-5" });
  expect(session.selectedModel).toBeNull();
  expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { model: expect.objectContaining({ id: "claude-sonnet-5" }) } });
});

it("honors the configured provider without forcing a model on first use", async () => {
  const { send, session } = panel();
  await send("launch_gsd");
  expect(session.provider).toBeInstanceOf(CodexProvider);
  expect(session.provider?.model).toBeNull();
});

it("restores effort on cold launch, cycles allowed levels and clears unsupported choices", async () => {
  const { send, session, settings } = panel("gpt-6.3-astra");
  await send("launch_gsd");
  expect(session.provider?.effort).toBe("persistent");
  await send("cycle_thinking_level");
  expect(session.provider?.effort).toBeNull();
  await send("set_thinking_level", {level: "xhigh"});
  expect(session.provider?.effort).toBe("xhigh");
  await send("set_thinking_level", {level: "persistent"});
  await send("set_model", {modelId: "claude-sonnet-5", provider: "Claude Code CLI"});
  expect(session.selectedBackend).toBe("claude-code");
  expect(session.selectedEffort).toBeNull();
  expect(settings.get("rokketWrapper.lastThinkingLevel")).toBe("off");
  await send("set_model", {modelId: "--config"});
  expect(session.selectedModel).toBe("claude-sonnet-5");
});

it("clears withdrawn effort in all open sessions after one refresh and keeps supported effort", async () => {
  const current = panel("gpt-6.3-astra");
  const other = connectPanel(current.host, "other");
  const supported = connectPanel(current.host, "supported");
  const panels = [current, other, supported];
  for (const panel of panels) await panel.send("launch_gsd");
  await supported.send("set_thinking_level", { level: "xhigh" });
  for (const panel of panels) panel.postMessage.mockClear();

  vi.mocked(discoverModels).mockResolvedValueOnce(codexModels([
    { slug: "gpt-6.3-astra", supported_reasoning_levels: ["low", "xhigh"] },
  ]));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  await current.send("get_available_models");
  for (const panel of panels) {
    expect(panel.postMessage).toHaveBeenCalledWith({ type: "available_models", models: [
      expect.objectContaining({ id: "gpt-6.3-astra", effortLevels: ["low", "xhigh"] }),
    ] });
  }
  for (const panel of panels) await panel.send("prompt", { text: "Check refreshed effort" });

  expect(spawn.mock.calls).toHaveLength(3);
  expect(spawn.mock.calls[0][1]).not.toContain("-c");
  expect(spawn.mock.calls[1][1]).not.toContain("-c");
  expect(spawn.mock.calls[2][1]).toContain('model_reasoning_effort="xhigh"');
  for (const panel of [current, other]) {
    expect(panel.session.selectedEffort).toBeNull();
    expect(panel.session.provider?.effort).toBeNull();
    expect(panel.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: {
      thinkingLevel: "off", model: expect.objectContaining({ effortLevels: ["low", "xhigh"] }),
    } }));
  }
  expect(supported.session.provider?.effort).toBe("xhigh");
});

it("accumulates reply costs across a same-provider model change but not a new conversation", async () => {
  const { host, postMessage, send, session } = panel("gpt-6.3-astra");
  const status = vi.fn();
  host.onStatusUpdate(status);
  await send("launch_gsd");
  const provider = session.provider!;
  const reply = (costUsd: number) => {
    session.provider!.emit("agent_start");
    session.provider!.emit("agent_end", { durationMs: 1, costUsd });
  };
  const costs = () => postMessage.mock.calls.map(([msg]) => msg).filter(msg => msg.type === "cost_update");
  reply(0.25);
  reply(0.25);
  await send("set_model", { modelId: "gpt-6.3-other", provider: "OpenAI" });
  expect(session.provider).toBe(provider);
  expect(provider.model).toBe("gpt-6.3-other");
  reply(0.25);
  expect(costs()).toMatchObject([
    { turnCost: 0.25, cumulativeCost: 0.25 },
    { turnCost: 0.25, cumulativeCost: 0.5 },
    { turnCost: 0.25, cumulativeCost: 0.75 },
  ]);
  await send("new_conversation");
  const resetStatus = status.mock.lastCall?.[0];
  await send("launch_gsd");
  reply(0.0625);
  expect(costs().at(-1)).toMatchObject({ turnCost: 0.0625, cumulativeCost: 0.0625 });
  expect(costs().at(-1)).not.toHaveProperty("costEpoch");
  expect(resetStatus).toMatchObject({ isStreaming: false, cost: 0 });
});

it("emits cost and tokens for two reset epochs and keeps the latest epoch through history restore", async () => {
  const { send, session, postMessage, settings } = panel("gpt-6.3-astra");
  const firstEpoch = "2d98c235-2376-408c-ae45-3bae66661078";
  const secondEpoch = "23c587e3-0062-43b2-aa42-bb49c93aa461";
  const costs = () => postMessage.mock.calls.map(([msg]) => msg).filter(msg => msg.type === "cost_update");
  const end = (provider: NonNullable<typeof session.provider>, costUsd: number, input: number) => {
    provider.emit("agent_end", { durationMs: 1, costUsd, usage: { input } });
  };
  await send("launch_gsd");
  const original = session.provider!;
  end(original, 0.75, 10);
  expect(costs()[0]).not.toHaveProperty("costEpoch");

  await send("new_conversation", { costEpoch: firstEpoch });
  await send("launch_gsd");
  const first = session.provider!;
  end(original, 0.5, 99);
  end(first, 0.125, 20);
  expect(costs()).toHaveLength(2);
  expect(costs()[1]).toMatchObject({ costEpoch: firstEpoch, turnCost: 0.125, cumulativeCost: 0.125, tokens: { input: 20 } });

  await send("new_conversation", { costEpoch: secondEpoch });
  await send("launch_gsd");
  const second = session.provider!;
  end(first, 0.5, 99);
  end(second, 0.25, 30);
  expect(costs()).toHaveLength(3);
  expect(costs()[2]).toMatchObject({ costEpoch: secondEpoch, turnCost: 0.25, cumulativeCost: 0.25, tokens: { input: 30 } });

  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  end(second, 0.5, 99);
  end(session.provider!, 0.0625, 40);
  expect(costs()).toHaveLength(4);
  expect(costs()[3]).toMatchObject({ costEpoch: secondEpoch, turnCost: 0.0625, cumulativeCost: 0.0625, tokens: { input: 40 } });
});

it("does not reattach an in-flight provider startup after a new conversation", async () => {
  const started = deferred<void>();
  const resume = deferred<void>();
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
  });
  const { send, session, postMessage } = panel("gpt-6.3-astra");
  const oldPrompt = send("prompt", { text: "Do not send old prompt" });
  await started.promise;
  const old = session.provider!;
  await send("new_conversation", { costEpoch: "ca770085-a0f2-4e6c-9daa-f372240d2179" });
  const newPrompt = send("prompt", { text: "Send only the new prompt" });
  resume.resolve();
  await Promise.all([oldPrompt, newPrompt]);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.results[0].value.input).toBe("Send only the new prompt");
  old.emit("message_chunk", "Do not show stale text");
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message_update" }));
});

const selectClaude = { modelId: "claude-sonnet-5", provider: "Claude Code CLI" };
const threadId = "98765900-2dd0-4fa0-a819-5cece199124a";
const savedHistoryKey = "rokketWrapper.conversationHistory";

function savedRecord() {
  return {
    id: "saved-session", title: "Saved", model: null, created: 1, modified: 1,
    messages: [{ role: "user", text: "Earlier prompt", timestamp: 1 }],
  };
}

async function offlineBridge(host: RokketWrapperWebviewProvider, sessionId = "test") {
  vi.useFakeTimers();
  const sendMessage = vi.spyOn(TelegramApi.prototype, "sendMessage")
    .mockResolvedValue({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  const sendChatAction = vi.spyOn(TelegramApi.prototype, "sendChatAction").mockResolvedValue(true);
  const topics = await host["getOrCreateTopicManager"]();
  vi.spyOn(topics, "getSessionForTopic").mockImplementation(id => id === 200 ? sessionId : undefined);
  const bridge = host["bridge"]!;
  bridge.setStreamingGranularity("off");
  let id = 0;
  const update = (message: Partial<TelegramMessage>) => ({
    update_id: ++id,
    message: { message_id: id, chat: { id: -1001, type: "supergroup" }, ...message },
  });
  const inject = (...messages: string[]) => bridge._testInjectUpdates(messages.map(text => update({ text, message_thread_id: 200 })));
  const injectGeneral = (text: string) => bridge._testInjectUpdates([update({ text })]);
  const injectPhoto = (caption: string, ...following: string[]) => bridge._testInjectUpdates([update({
    caption, message_thread_id: 200, photo: [{ file_id: "picture", file_unique_id: "unique", width: 1, height: 1 }],
  }), ...following.map(text => update({ text, message_thread_id: 200 }))]);
  return { inject, injectGeneral, injectPhoto, sendMessage, sendChatAction, bridge, topics };
}

it("drops a pending Telegram edit as soon as extension disposal starts", async () => {
  const { host } = panel();
  const { bridge, topics, sendMessage } = await offlineBridge(host);
  bridge.setStreamingGranularity("throttled");
  vi.spyOn(topics, "getTopicForSession").mockReturnValue(200);
  const closing = deferred<void>();
  vi.spyOn(topics, "disposeAll").mockReturnValue(closing.promise);
  const placeholder = deferred<TelegramMessage>();
  sendMessage.mockReturnValueOnce(placeholder.promise);
  const edit = vi.spyOn(TelegramApi.prototype, "editMessageText")
    .mockResolvedValue({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  bridge.handleStreamingChunk("test", "Partial answer");
  bridge.handleTurnFailure("test");
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const disposing = host.disposeAsync();
  placeholder.resolve({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  await vi.advanceTimersByTimeAsync(0);
  closing.resolve();
  await disposing;
  expect(edit).not.toHaveBeenCalled();
});

it.each(["resolves", "rejects"])("drops a photo that %s during host disposal and stops the old update batch", async outcome => {
  const { host, send, session, postMessage } = panel();
  const { injectPhoto, sendMessage, sendChatAction, topics } = await offlineBridge(host);
  await send("set_model", selectClaude);
  await send("prompt", { text: "Seed an idle provider" });
  const child = spawn.mock.results[0].value;
  child.json({ type: "result", subtype: "success", session_id: threadId });
  expect(session.provider).not.toBeNull();
  expect(session.isStreaming).toBe(false);
  const write = vi.spyOn(child.stdin, "write");
  postMessage.mockClear();
  sendMessage.mockClear();
  sendChatAction.mockClear();
  const downloading = deferred<void>();
  const download = deferred<Awaited<ReturnType<TelegramApi["downloadFile"]>>>();
  vi.spyOn(TelegramApi.prototype, "getFile").mockResolvedValue({ file_id: "picture", file_unique_id: "unique", file_path: "picture.png" });
  vi.spyOn(TelegramApi.prototype, "downloadFile").mockImplementationOnce(() => {
    downloading.resolve();
    return download.promise;
  });
  const closing = deferred<void>();
  const disposeTopics = vi.spyOn(topics, "disposeAll").mockReturnValue(closing.promise);
  const delivery = injectPhoto("Do not send this caption", "/whoami");
  await downloading.promise;
  const disposing = host.disposeAsync();
  expect(host.disposeAsync()).toBe(disposing);
  expect(disposeTopics).toHaveBeenCalledTimes(1);
  if (outcome === "resolves") download.resolve({ base64: "aW1hZ2U=", mimeType: "image/png" });
  else download.reject(new Error("Offline photo download failure"));
  try {
    await delivery;
    expect.soft(write).not.toHaveBeenCalled();
    expect.soft(spawn).toHaveBeenCalledTimes(1);
    expect.soft(sendChatAction).not.toHaveBeenCalled();
    expect.soft(sendMessage).not.toHaveBeenCalled();
    expect.soft(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  } finally {
    closing.resolve();
    await disposing;
  }
  await vi.advanceTimersByTimeAsync(4500);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels Telegram CLI preparation already inside the host before topic disposal finishes", async () => {
  const { host, send, session, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendChatAction, topics } = await offlineBridge(host);
  await send("launch_gsd");
  const gate = pausePreparation();
  const closing = deferred<void>();
  vi.spyOn(topics, "disposeAll").mockReturnValue(closing.promise);
  const preparation = vi.spyOn(session.provider!, "prompt");
  const delivery = inject("Do not launch for this prompt");
  await gate.entered;
  expect(preparation).toHaveBeenCalledTimes(1);
  expect(sendChatAction).toHaveBeenCalledTimes(1);
  const preparing = preparation.mock.results[0].value;
  const disposing = host.disposeAsync();
  gate.resume();
  try {
    await Promise.all([delivery, preparing]);
    expect.soft(spawn).not.toHaveBeenCalled();
    expect.soft(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
    expect.soft(sendChatAction).toHaveBeenCalledTimes(1);
  } finally {
    closing.resolve();
    await disposing;
  }
  await vi.advanceTimersByTimeAsync(4500);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not resume Telegram delivery waiting for host provider startup during disposal", async () => {
  const { host, send, session, postMessage } = panel("gpt-6.3-astra");
  const { inject, topics } = await offlineBridge(host);
  await send("launch_gsd");
  await send("set_model", selectClaude);
  const entered = deferred<void>();
  const resume = deferred<void>();
  const realStart = ClaudeCodeProvider.prototype.start;
  vi.spyOn(ClaudeCodeProvider.prototype, "start").mockImplementationOnce(async function (this: ClaudeCodeProvider, cwd) {
    await realStart.call(this, cwd);
    entered.resolve();
    await resume.promise;
  });
  const closing = deferred<void>();
  vi.spyOn(topics, "disposeAll").mockReturnValue(closing.promise);
  const delivery = inject("Do not prompt the newly launched provider");
  await entered.promise;
  const launch = session.launchPromise!;
  const prompt = vi.spyOn(session.provider!, "prompt");
  const disposing = host.disposeAsync();
  resume.resolve();
  try {
    await launch;
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(prompt).not.toHaveBeenCalled();
    expect.soft(spawn).not.toHaveBeenCalled();
    expect.soft(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  } finally {
    closing.resolve();
    await Promise.all([delivery, disposing]);
  }
});

it("does not open a Telegram-requested window after disposal starts during the handoff write", async () => {
  const { host, settings } = panel();
  const { injectGeneral, topics } = await offlineBridge(host);
  const writing = deferred<void>();
  const write = deferred<void>();
  const originalUpdate = host["context"].globalState.update.bind(host["context"].globalState);
  vi.spyOn(host["context"].globalState, "update").mockImplementation(async (key, value) => {
    if (key === "gsd.telegramPendingLaunch" && value !== undefined) {
      writing.resolve();
      await write.promise;
    }
    await originalUpdate(key, value);
  });
  const closing = deferred<void>();
  vi.spyOn(topics, "disposeAll").mockReturnValue(closing.promise);
  const delivery = injectGeneral("/launch .");
  await writing.promise;
  const disposing = host.disposeAsync();
  write.resolve();
  try {
    await delivery;
    expect(executeCommand).not.toHaveBeenCalled();
    expect(settings.get("gsd.telegramPendingLaunch")).toBeUndefined();
  } finally {
    closing.resolve();
    await disposing;
  }
});

it("retains a Telegram-only prompt before its reply and replays it once when the sidebar reattaches", async () => {
  const { host, settings } = panel();
  const firstView = resolveSidebar(host);
  const session = host["getSession"](firstView.id!);
  const { injectPhoto } = await offlineBridge(host, firstView.id!);
  const image = { base64: "Zml4dHVyZSBwaWN0dXJl", mimeType: "image/png" };
  vi.spyOn(TelegramApi.prototype, "getFile").mockResolvedValue({ file_id: "picture", file_unique_id: "unique", file_path: "picture.png" });
  vi.spyOn(TelegramApi.prototype, "downloadFile").mockResolvedValue(image);
  await firstView.send("set_model", selectClaude);
  await firstView.send("launch_gsd");

  await injectPhoto("Look at the photo");
  const child = spawn.mock.results[0].value;
  const conversationId = session.conversationId;
  expect(conversationId).toBeTruthy();
  expect(session.selectedModel).toBe(selectClaude.modelId);
  expect(session.conversationMessages).toEqual([{ role: "user", text: "Look at the photo", timestamp: expect.any(Number) }]);
  expect(child.input).toContain(image.base64);
  const livePackets = firstView.posts.mock.calls.map(([message]) => message.type);
  expect(livePackets.filter(type => type === "telegram_user_message")).toHaveLength(1);
  expect(livePackets.indexOf("telegram_user_message")).toBeLessThan(livePackets.indexOf("agent_start"));

  firstView.dispose();
  child.json({ type: "assistant", message: { content: [{ type: "text", text: "Partial telegram reply" }] } });
  const nextView = resolveSidebar(host);
  await nextView.send("ready");
  expect(nextView.id).toBe(firstView.id);
  expect(nextView.posts).toHaveBeenCalledWith(expect.objectContaining({
    type: "session_switched", state: expect.objectContaining({ sessionId: conversationId, isStreaming: true }),
    messages: [expect.objectContaining({ role: "user", content: "Look at the photo" })],
  }));
  expect(nextView.posts).toHaveBeenCalledWith(expect.objectContaining({
    type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Partial telegram reply" },
  }));
  expect(nextView.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  child.json({ type: "result", subtype: "success", session_id: threadId });
  expect(settings.get(savedHistoryKey)).toMatchObject([{ id: conversationId, messages: [
    { role: "user", text: "Look at the photo" }, { role: "assistant", text: "Partial telegram reply" },
  ] }]);
  expect(JSON.stringify(settings.get(savedHistoryKey))).not.toContain(image.base64);
});

it("retains linked prompts alongside local prompts, excludes General, and starts a new Telegram transcript", async () => {
  const { host, send, session, postMessage } = panel();
  const { bridge, inject, injectGeneral } = await offlineBridge(host);
  bridge.setGeneralSession("test");
  await send("set_model", selectClaude);
  await send("prompt", { text: "Local question" });
  const child = spawn.mock.results[0].value;
  const previousId = session.conversationId;
  child.json({ type: "result", subtype: "success", session_id: threadId });
  await injectGeneral("General question");
  expect(child.input).toContain("General question");
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message", text: "General question" }));
  child.json({ type: "result", subtype: "success", session_id: threadId });
  await inject("Linked question");
  expect(session.conversationId).toBe(previousId);
  expect(session.conversationMessages.map(message => message.text)).toEqual(["Local question", "Linked question"]);
  await send("new_conversation");
  expect(session.conversationId).toBeNull();
  expect(session.conversationMessages).toEqual([]);
  await inject("Start a new Telegram conversation");
  expect(session.conversationId).toBeTruthy();
  expect(session.conversationId).not.toBe(previousId);
  expect(session.conversationMessages.map(message => message.text)).toEqual(["Start a new Telegram conversation"]);
  expect(session.selectedModel).toBe(selectClaude.modelId);
});

it("does not mirror or retain a linked prompt rejected before the provider starts the turn", async () => {
  const { host, send, session, postMessage } = panel();
  const { inject, sendMessage } = await offlineBridge(host);
  await send("set_model", selectClaude);
  await send("launch_gsd");
  spawn.mockImplementationOnce(() => { throw new Error("Offline launch rejection"); });
  await inject("Do not retain a rejected prompt");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  expect(session.conversationId).toBeNull();
  expect(session.conversationMessages).toEqual([]);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage.mock.calls[0][1]).toMatch(/retry/i);
  expect(sendMessage.mock.calls[0][1]).not.toContain("Offline launch rejection");
});

it.each(["before", "after"])("rejects a local draft %s Telegram starts streaming", async order => {
  const { host, send, postMessage } = panel("gpt-6.3-astra");
  const { inject } = await offlineBridge(host);
  await send("launch_gsd");
  await send("set_model", selectClaude);
  const gate = pausePreparation();
  const delivery = inject("Only Telegram until the turn ends");
  await gate.entered;
  const messages = () => postMessage.mock.calls.map(([message]) => message);
  const submitLocal = () => send("prompt", { text: "Local draft", promptId: "local-draft" });
  if (order === "before") await submitLocal();
  expect(spawn).not.toHaveBeenCalled();
  gate.resume();
  await delivery;
  if (order === "after") await submitLocal();
  expect(spawn).toHaveBeenCalledTimes(1);
  const child = spawn.mock.results[0].value;
  expect(child.input).toContain("Only Telegram until the turn ends");
  expect(child.input).not.toContain("Local draft");
  expect(messages().filter(message => message.type === "prompt_blocked" || message.type === "prompt_accepted"))
    .toEqual([{ type: "prompt_blocked", reason: "busy", promptId: "local-draft" }]);
  const start = messages().findIndex(message => message.type === "agent_start");
  const reject = messages().findIndex(message => message.type === "prompt_blocked");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(reject < start).toBe(order === "before");
  child.json({ type: "result", subtype: "success", session_id: threadId });

  await send("prompt", { text: "Local draft", promptId: "local-retry" });
  expect(child.input).toContain("Local draft");
  const accept = messages().findIndex(message => message.type === "prompt_accepted" && message.promptId === "local-retry");
  expect(accept).toBeGreaterThan(start);
  expect(accept).toBeLessThan(messages().map(message => message.type).lastIndexOf("agent_start"));
});

it.each(["failure", "interrupt"])("admits the validated tagged prompt before startup and allows retry after startup %s", async outcome => {
  const { send, postMessage } = panel("gpt-6.3-astra");
  const entered = deferred<void>();
  const release = deferred<void>();
  const start = CodexProvider.prototype.start;
  const accepted = { type: "prompt_accepted", promptId: "first" };
  let hadAcceptedAtStart = false;
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async function (this: CodexProvider, cwd) {
    hadAcceptedAtStart = postMessage.mock.calls.some(([message]) => message.type === accepted.type && message.promptId === accepted.promptId);
    entered.resolve();
    await release.promise;
    if (outcome === "failure") throw new Error("fixture start failure");
    await start.call(this, cwd);
  });
  const pending = send("prompt", { text: "Never sent", promptId: "first" });
  await entered.promise;
  if (outcome === "interrupt") await send("interrupt");
  release.resolve();
  await pending;
  expect(spawn).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_end" }));
  expect(hadAcceptedAtStart).toBe(true);
  await send("prompt", { text: "Retry", promptId: "retry" });
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_accepted", promptId: "retry" });
  expect(spawn.mock.results.map(result => result.value.input)).toEqual(["Retry"]);
});

it("releases the matching local draft immediately when interrupted during model validation", async () => {
  const { send, postMessage } = panel("gpt-6.3-astra");
  const discovery = deferred<Awaited<ReturnType<typeof discoverModels>>>();
  vi.mocked(discoverModels).mockReturnValueOnce(discovery.promise);
  const first = send("prompt", { text: "Never admitted", promptId: "interrupted" });
  await send("interrupt");
  const rejections = () => postMessage.mock.calls.filter(([msg]) => msg.type === "prompt_blocked").map(([msg]) => msg);
  const beforeDiscovery = rejections();
  discovery.resolve(codexModels([{ slug: "gpt-6.3-astra" }]));
  await first;
  expect(beforeDiscovery).toEqual([{ type: "prompt_blocked", reason: "busy", promptId: "interrupted" }]);
  expect(rejections()).toEqual(beforeDiscovery);
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "prompt_accepted" }));
  expect(spawn).not.toHaveBeenCalled();
  await send("prompt", { text: "Try again", promptId: "retry" });
  expect(spawn.mock.results.map(result => result.value.input)).toEqual(["Try again"]);
});

it("rejects a tagged cold prompt for an ambiguous model without admitting it", async () => {
  const { send, postMessage } = panel("team/legacy-model");
  await send("prompt", { text: "Wait for model selection", promptId: "choose-model" });
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "model", promptId: "choose-model" });
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "prompt_accepted" }));
  expect(spawn).not.toHaveBeenCalled();
});

it("interrupts restore preparation before agent_start and discards the queued Telegram delivery", async () => {
  const { host, settings } = panel("gpt-6.3-astra");
  const view = resolveSidebar(host);
  const { inject, sendMessage } = await offlineBridge(host, view.id!);
  settings.set(savedHistoryKey, [savedRecord()]);
  const gate = pausePreparation();
  const restore = view.send("switch_session", { path: "saved-session" });
  await gate.entered;
  const queued = inject("Do not send after interrupting preparation");
  await vi.advanceTimersByTimeAsync(800);
  const current = resolveSidebar(host);
  view.dispose();
  await current.send("ready");
  await current.send("interrupt");
  await queued;
  gate.resume();
  await restore;

  expect(spawn).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(-1001, expect.stringContaining("restore did not finish"), { message_thread_id: 200 });
  const snapshot = (data: object) => ({ type: "state", data: expect.objectContaining(data) });
  expect(view.posts).toHaveBeenCalledWith(expect.objectContaining({ type: "session_switched", state: expect.objectContaining({ restoreActive: true }) }));
  expect(current.posts).toHaveBeenCalledWith(snapshot({ restoreActive: true, isStreaming: false, promptBlock: "restore" }));
  expect(current.posts).toHaveBeenCalledWith(snapshot({ restoreActive: false, promptBlock: "restore" }));
  for (const panel of [view, current]) {
    expect(panel.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent_start" }));
    expect(panel.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  }
  await current.send("prompt", { text: "Keep the unsent draft", promptId: "blocked" });
  expect(current.posts).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "restore", promptId: "blocked" });
  await current.send("new_conversation");
  expect(current.posts).toHaveBeenCalledWith(snapshot({ restoreActive: false, promptBlock: null }));
  await current.send("prompt", { text: "New conversation" });
  expect(spawn.mock.results.map(result => result.value.input)).toEqual(["New conversation"]);
  current.dispose();
});

it("clears the process starting status when a restore launch is interrupted", async () => {
  const { send, postMessage, settings } = panel("gpt-6.3-astra");
  settings.set(savedHistoryKey, [savedRecord()]);
  const entered = deferred<void>();
  const resume = deferred<void>();
  const start = CodexProvider.prototype.start;
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async function (this: CodexProvider, cwd) {
    entered.resolve();
    await resume.promise;
    await start.call(this, cwd);
  });
  const restore = send("switch_session", { path: "saved-session" });
  await entered.promise;
  const status = () => postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "process_status").at(-1);
  const beforeInterrupt = status();
  await send("interrupt");
  const beforeLateStartup = status();
  resume.resolve();
  await restore;
  expect(beforeInterrupt).toEqual({ type: "process_status", status: "starting" });
  expect(beforeLateStartup).toEqual({ type: "process_status", status: "stopped" });
  expect(status()).toEqual(beforeLateStartup);
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["gpt-6.3-astra", "team/legacy-model"])("shows the pending restore on reattachment while discovery validates %s", async model => {
  const { host, settings } = panel(model);
  const discovery = deferred<Awaited<ReturnType<typeof discoverModels>>>();
  vi.mocked(discoverModels).mockReturnValueOnce(discovery.promise);
  const old = resolveSidebar(host);
  const { inject, sendMessage } = await offlineBridge(host, old.id!);
  settings.set(savedHistoryKey, [savedRecord()]);
  const restore = old.send("switch_session", { path: "saved-session" });
  old.dispose();
  const queued = inject("Discard the delivery that arrived while detached");
  await vi.advanceTimersByTimeAsync(500);
  const current = resolveSidebar(host);
  const ready = current.send("ready");
  const activeBeforeDiscovery = current.posts.mock.calls.some(([message]) =>
    message.type === "state" && (message.data as { restoreActive?: boolean }).restoreActive === true);
  await current.send("interrupt");
  discovery.resolve(codexModels([{ slug: "gpt-6.3-astra" }]));
  await Promise.all([restore, ready, queued]);
  expect(activeBeforeDiscovery).toBe(true);
  const restoreStates = current.posts.mock.calls.flatMap(([message]) => {
    const data = message.data as { restoreActive?: boolean; promptBlock?: string } | undefined;
    return message.type === "state" && data?.restoreActive !== undefined ? [data] : [];
  });
  expect(restoreStates.at(-1)).toMatchObject({ promptBlock: "restore", restoreActive: false });
  expect(spawn).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(-1001, expect.stringContaining("restore did not finish"), { message_thread_id: 200 });
  current.dispose();
});

it.each([false, true])("holds a detached sidebar delivery until reattachment (conversation changed: %s)", async changed => {
  const { host } = panel("gpt-6.3-astra");
  const old = resolveSidebar(host);
  const { inject, sendMessage } = await offlineBridge(host, old.id!);
  await old.send("launch_gsd");
  old.dispose();
  old.posts.mockClear();
  const pending = inject("Queued while detached");
  await vi.advanceTimersByTimeAsync(500);
  const beforeReattach = sendMessage.mock.calls.length;
  const current = resolveSidebar(host);
  expect(current.id).toBe(old.id);
  if (changed) await current.send("new_conversation");
  await vi.advanceTimersByTimeAsync(2500);
  await pending;

  expect(beforeReattach).toBe(0);
  expect(old.posts).not.toHaveBeenCalled();
  if (changed) {
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(-1001, expect.stringContaining("the conversation changed"), { message_thread_id: 200 });
    expect(spawn).not.toHaveBeenCalled();
    expect(current.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  } else {
    expect(sendMessage).not.toHaveBeenCalled();
    expect(spawn.mock.results.map(result => result.value.input)).toEqual(["Queued while detached"]);
    expect(current.posts.mock.calls.filter(([message]) => message.type === "telegram_user_message")).toEqual([
      [{ type: "telegram_user_message", text: "Queued while detached", images: undefined }],
    ]);
  }
  current.dispose();
});

it("tags provider turn, usage, failure and cancellation packets with the owning reset epoch", async () => {
  const { send, postMessage } = panel();
  const costEpoch = "cbaadec2-0ea0-4821-85c7-b31f984c25bd";
  const nextEpoch = "d94317fe-0ba2-4f12-9135-7887370c7108";
  await send("set_model", selectClaude);
  await send("new_conversation", { costEpoch });
  await send("prompt", { text: "Trace the real adapter events" });
  const child = spawn.mock.results[0].value;
  child.json({ type: "system", subtype: "init", session_id: threadId, model: "claude-sonnet-5" });
  child.json({ type: "assistant", message: {
    content: [{ type: "text", text: "Fixture reply" }, { type: "tool_use", name: "Read", id: "tool", input: { path: "fixture" } }],
    usage: { input_tokens: 9, output_tokens: 2 },
  } });
  child.json({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "ok" }] } });
  child.json({ type: "result", subtype: "success", session_id: threadId, total_cost_usd: 0.125,
    modelUsage: { "claude-sonnet-5": { contextWindow: 1234, inputTokens: 9, outputTokens: 2 } },
  });
  const packets = () => postMessage.mock.calls.map(([message]) => message);
  const turnTypes = ["agent_start", "message_update", "tool_execution_start", "message_end", "tool_execution_end", "session_stats", "cost_update", "agent_end"];
  expect(packets().filter(message => turnTypes.includes(String(message.type)))).toEqual(
    turnTypes.map(type => expect.objectContaining({ type, costEpoch })),
  );
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "message_end", costEpoch,
    message: { role: "assistant", usage: { input: 9, output: 2, cacheRead: undefined, cacheWrite: undefined } },
  }));
  expect(postMessage).toHaveBeenCalledWith({ type: "session_stats", costEpoch, data: { contextWindow: 1234 } });
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", costEpoch,
    data: { model: expect.objectContaining({ id: "claude-sonnet-5" }) },
  }));
  expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { telegramSyncActive: false } });

  await send("prompt", { text: "Cancel this turn" });
  postMessage.mockClear();
  await send("new_conversation", { costEpoch: nextEpoch });
  child.json({ type: "assistant", message: { content: [{ type: "text", text: "Ignored old reply" }] } });
  expect(packets().filter(message => turnTypes.includes(String(message.type)))).toEqual([{ type: "agent_end", costEpoch, messages: [] }]);
  await send("prompt", { text: "Fail the next turn" });
  spawn.mock.results[1].value.emit("close", 1, null);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_start", costEpoch: nextEpoch }));
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "process_exit", costEpoch: nextEpoch }));
  expect(postMessage).toHaveBeenCalledWith({ type: "process_status", status: "crashed", costEpoch: nextEpoch });
});

it.each([true, false])("recovers from a failed Claude result (usage available: %s)", async hasUsage => {
  const { host, send, session, postMessage, settings } = panel();
  const status = vi.fn();
  host.onStatusUpdate(status);
  await send("set_model", selectClaude);
  const costEpoch = "fixture-epoch";
  await send("new_conversation", { costEpoch });
  await send("prompt", { text: "Begin the retained conversation" });
  const child = spawn.mock.results[0].value;
  const provider = session.provider;
  const conversationId = session.conversationId;
  child.json({ type: "system", subtype: "init", session_id: threadId, model: "claude-sonnet-5" });
  child.json({ type: "result", subtype: "success", session_id: threadId, total_cost_usd: 0 });

  const { bridge, inject, sendMessage, sendChatAction, topics } = await offlineBridge(host);
  vi.spyOn(topics, "getTopicForSession").mockImplementation(id => id === "test" ? 200 : undefined);
  bridge.setStreamingGranularity("throttled");
  const end = vi.spyOn(bridge, "handleAgentEnd");
  const edit = vi.spyOn(TelegramApi.prototype, "editMessageText")
    .mockResolvedValue({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  await inject("Send a prompt that fails");
  expect(child.input).toContain("Send a prompt that fails");
  child.json({ type: "assistant", message: { content: [{ type: "text", text: "Unfinished reply" }] } });
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendChatAction).toHaveBeenCalledTimes(1);
  postMessage.mockClear();

  const failedResult = {
    type: "result", subtype: "success", is_error: true, session_id: threadId, total_cost_usd: 0.25,
    ...(hasUsage ? { modelUsage: { "claude-sonnet-5": {
      inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, contextWindow: 1234,
    } } } : {}),
  };
  child.json(failedResult);
  child.json(failedResult);
  await vi.advanceTimersByTimeAsync(10_000);
  const failedPackets = postMessage.mock.calls.map(([message]) => message);
  expect(failedPackets.filter(packet => packet.type === "error")).toEqual([{
    type: "error", message: "Claude Code reported a failed turn.", turnFailed: true, costEpoch,
  }]);
  expect(failedPackets.filter(packet => packet.type === "cost_update")).toEqual([expect.objectContaining({
    costEpoch, runId: "test", turnCost: 0.25, cumulativeCost: 0.25,
    tokens: hasUsage ? { input: 7, output: 3, cacheRead: 2, cacheWrite: 1 } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(hasUsage ? {} : { usageUnavailable: true }),
  })]);
  if (hasUsage) {
    expect(failedPackets.find(packet => packet.type === "cost_update")).not.toHaveProperty("usageUnavailable");
    expect(postMessage).toHaveBeenCalledWith({ type: "session_stats", costEpoch, data: { contextWindow: 1234 } });
  }
  expect(failedPackets.map(packet => packet.type)).not.toContain("agent_end");
  expect(failedPackets.map(packet => packet.type)).not.toContain("process_exit");
  expect(failedPackets.map(packet => packet.type)).not.toContain("process_status");
  expect(session.provider).toBe(provider);
  expect(session.isStreaming).toBe(false);
  expect(session.providerFailed).toBe(false);
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ isStreaming: false, cost: 0.25 }));
  expect(child.kill).not.toHaveBeenCalled();
  expect(settings.has(savedHistoryKey)).toBe(false);
  expect(session.currentAssistantText).toBe("");
  expect(session.lastUserMessage).toBeNull();
  expect(end).not.toHaveBeenCalled();
  expect(edit).toHaveBeenCalledTimes(1);
  const failureText = edit.mock.calls[0][2];
  expect(failureText).toMatch(/failed.*retry/is);
  expect(failureText).not.toMatch(/Done|Claude Code reported/i);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendChatAction).toHaveBeenCalledTimes(1);

  bridge.setStreamingGranularity("off");
  await inject("Retry on the same thread");
  expect(child.input).toContain("Retry on the same thread");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(session.conversationId).toBe(conversationId);
  child.json({ type: "assistant", message: { content: [{ type: "text", text: "Successful retry" }] } });
  child.json({ type: "result", subtype: "success", session_id: threadId, total_cost_usd: 0.5 });
  await vi.advanceTimersByTimeAsync(0);
  expect(end).toHaveBeenCalledExactlyOnceWith("test", "Successful retry");
  expect(sendMessage.mock.calls.filter(([, text]) => text.includes("Successful retry"))).toEqual([
    [-1001, expect.stringContaining("Successful retry"), expect.objectContaining({ message_thread_id: 200 })],
  ]);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_end", costEpoch }));
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "cost_update", costEpoch, turnCost: 0.25, cumulativeCost: 0.5, usageUnavailable: true,
  }));
  expect(session.conversationMessages.filter(message => message.role === "assistant").map(message => message.text))
    .toEqual(["Successful retry"]);
  expect(settings.has(savedHistoryKey)).toBe(true);
});

it("keeps a failed Claude history restore blocked across sidebar reattachment", async () => {
  const { host, settings } = panel();
  settings.set(savedHistoryKey, [savedRecord()]);
  const first = resolveSidebar(host);
  await first.send("set_model", selectClaude);
  await first.send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[0].value;
  expect(summary.input).toContain("Earlier prompt");
  first.dispose();
  const second = resolveSidebar(host);
  await second.send("ready");
  await second.send("launch_gsd");
  expect(second.posts).toHaveBeenCalledWith(expect.objectContaining({ type: "session_switched", state: expect.objectContaining({
    sessionId: "saved-session", promptBlock: "restore", restoreActive: true,
  }), messages: [{ role: "user", content: "Earlier prompt", timestamp: 1 }] }));
  expect(spawn).toHaveBeenCalledTimes(1);
  summary.json({ type: "result", subtype: "error_during_execution", session_id: threadId, total_cost_usd: 0.25 });
  expect(second.posts).toHaveBeenCalledWith(expect.objectContaining({ type: "error", turnFailed: true }));
  expect(second.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent_end" }));
  expect(second.posts).not.toHaveBeenCalledWith(expect.objectContaining({ type: "process_exit" }));
  expect(summary.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  expect(host["getSession"](second.id!).workflowFsWatcher).toBeNull();
  second.dispose();

  const third = resolveSidebar(host);
  await third.send("ready");
  await third.send("launch_gsd");
  expect(third.posts).toHaveBeenCalledWith(expect.objectContaining({ type: "session_switched", state: expect.objectContaining({
    sessionId: "saved-session", promptBlock: "restore", restoreActive: false,
  }) }));
  await third.send("prompt", { text: "Do not send against an incomplete summary", promptId: "restore-blocked" });
  expect(third.posts).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "restore", promptId: "restore-blocked" });
  expect(spawn).toHaveBeenCalledTimes(1);
  await third.send("new_conversation");
  await third.send("prompt", { text: "Start fresh instead" });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1][1]).not.toContain(threadId);
  third.dispose();
});

it("asks for an explicit model if launching before ready with an unknown legacy selection", async () => {
  const { send, session, settings, postMessage } = panel("team/legacy-model");
  const cwd = `${process.cwd()}/fixture project`;
  await send("launch_gsd", { cwd });
  expect(session.provider).toBeNull();
  expect(postMessage).toHaveBeenCalledWith({ type: "process_status", status: "running" });
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ model: null, promptBlock: "model" }) }));
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Select model"));

  await send("ready");
  await send("prompt", { text: "Blocked before choosing" });
  expect(spawn).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "model" });
  expect(settings.get("rokketWrapper.lastModel")).toBe("team/legacy-model");
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "available_models", models: expect.arrayContaining([
    expect.objectContaining({ id: selectClaude.modelId, provider: selectClaude.provider }),
  ]) }));
  await send("set_model", selectClaude);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: null }) }));
  await send("prompt", { text: "Send after choosing" });
  expect(spawn.mock.calls.map(([command]) => command)).toEqual(["claude"]);
  expect(spawn.mock.calls[0][2].cwd).toBe(cwd);
  expect(spawn.mock.results[0].value.input).toContain("Send after choosing");
});

it("returns a prompt racing the initial model state without starting a turn", async () => {
  const gate = deferred<Awaited<ReturnType<typeof discoverModels>>>();
  vi.mocked(discoverModels).mockReturnValueOnce(gate.promise);
  const { send, session, postMessage } = panel("team/legacy-model");
  const ready = send("ready");
  const earlySend = send("prompt", { text: "Draft submitted before initial state" });
  gate.resolve(codexModels([{ slug: "gpt-6.3-astra" }]));
  await Promise.all([ready, earlySend]);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: "model" }) }));
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "model" });
  expect(session.conversationMessages).toEqual([]);
  expect(spawn).not.toHaveBeenCalled();
});

it("does not replace history or send its summary before resolving an unknown legacy selection", async () => {
  const { send, settings, postMessage } = panel("team/legacy-model");
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  expect(spawn).not.toHaveBeenCalled();
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session_switched" }));
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Select model"));
  await send("set_model", selectClaude);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: null }) }));
  await send("switch_session", { path: "saved-session" });
  expect(spawn.mock.calls.map(([command]) => command)).toEqual(["claude"]);
  expect(spawn.mock.results[0].value.input).toContain("Earlier prompt");
});

it("can send normally after choosing a model when history was not replaced", async () => {
  const { send, settings, session } = panel("team/legacy-model");
  settings.set(savedHistoryKey, [savedRecord()]);
  const original = { role: "user" as const, text: "Original conversation", timestamp: 1 };
  session.conversationId = "original";
  session.conversationMessages.push(original);
  await send("switch_session", { path: "saved-session" });
  await send("set_model", { modelId: "gpt-6.3-astra", provider: "OpenAI" });
  await send("prompt", { text: "Continue the original" });
  expect(session.conversationId).toBe("original");
  expect(session.conversationMessages[0]).toBe(original);
  expect(spawn.mock.results[0].value.input).toBe("Continue the original");
});

it("does not route a real Telegram delivery through an unknown legacy selection", async () => {
  const { host, send, session, postMessage } = panel("team/legacy-model");
  const { inject, sendMessage } = await offlineBridge(host);
  await send("launch_gsd");
  await inject("Blocked Telegram prompt");
  expect(spawn).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(-1001, expect.stringMatching(/retry/i), expect.objectContaining({ message_thread_id: 200 }));
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  expect(session.conversationId).toBeNull();
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Select model"));
  await send("set_model", { modelId: "gpt-6.3-astra", provider: "OpenAI" });
  await inject("Send through chosen Codex model");
  expect(spawn.mock.calls.map(([command]) => command)).toEqual(["codex"]);
  expect(spawn.mock.results[0].value.input).toBe("Send through chosen Codex model");
});

it("queues Telegram during restore preparation and waits for the summary turn to complete", async () => {
  const { host, send, settings, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  const abort = vi.spyOn(CodexProvider.prototype, "abort");
  settings.set(savedHistoryKey, [savedRecord()]);
  const gate = pausePreparation();
  const restore = send("switch_session", { path: "saved-session" });
  await gate.entered;
  await send("prompt", { text: "Race the restore preparation" });
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "restore" });
  const queued = inject("Telegram after restore");
  await vi.advanceTimersByTimeAsync(800);
  expect(abort).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));

  gate.resume();
  await restore;
  const summary = spawn.mock.results[0].value;
  expect(summary.input).toContain("Earlier prompt");
  summary.json({ type: "thread.started", thread_id: threadId });
  await vi.advanceTimersByTimeAsync(5000);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(summary.kill).not.toHaveBeenCalled();
  expect(sendMessage).not.toHaveBeenCalled();

  summary.json({ type: "turn.completed" });
  await queued;
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1][1].slice(0, 2)).toEqual(["exec", "resume"]);
  expect(spawn.mock.calls[1][1]).toContain(threadId);
  expect(spawn.mock.results[1].value.input).toBe("Telegram after restore");
});

it("drains two restored Telegram prompts on the same Claude process without interrupting a reply", async () => {
  const { host, send, session, settings } = panel();
  const { inject, sendMessage } = await offlineBridge(host);
  await send("set_model", selectClaude);
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  const child: FakeChild = spawn.mock.results[0].value;
  const questions = () => child.input.trim().split("\n").map(line => JSON.parse(line).message.content[0].text);
  const summary = questions()[0];
  expect(summary).toContain("Earlier prompt");
  child.json({ type: "system", subtype: "init", session_id: threadId, model: "claude-sonnet-5" });

  const first = "First queued question";
  const second = "Second queued question";
  const queued = inject(first, second);
  await vi.advanceTimersByTimeAsync(119_000);
  expect(questions()).toEqual([summary]);
  expect(child.kill).not.toHaveBeenCalled();

  const write = child.stdin.write.bind(child.stdin);
  vi.spyOn(child.stdin, "write").mockImplementationOnce((chunk, encoding, callback) => {
    const wrote = write(chunk, encoding);
    if (typeof callback === "function") setTimeout(callback, 2_000);
    return wrote;
  });
  child.json({ type: "result", subtype: "success", session_id: threadId });
  await vi.advanceTimersByTimeAsync(0);
  expect(questions()).toEqual([summary, first]);
  expect(session.isStreaming).toBe(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(child.kill).not.toHaveBeenCalled();
  expect(questions()).toEqual([summary, first]);
  expect(session.pendingPrompt).toBeNull();
  expect(session.isStreaming).toBe(true);

  child.json({ type: "assistant", message: { content: [{ type: "text", text: "First reply" }] } });
  child.json({ type: "result", subtype: "success", session_id: threadId });
  await vi.advanceTimersByTimeAsync(800);
  await queued;
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(child.kill).not.toHaveBeenCalled();
  expect(questions()).toEqual([summary, first, second]);
  expect(session.isStreaming).toBe(true);
  child.json({ type: "assistant", message: { content: [{ type: "text", text: "Second reply" }] } });
  child.json({ type: "result", subtype: "success", session_id: threadId });
  expect(session.conversationId).toBe("saved-session");
  expect(session.conversationMessages.map(message => [message.role, message.text])).toEqual([
    ["user", "Earlier prompt"], ["user", first], ["assistant", "First reply"],
    ["user", second], ["assistant", "Second reply"],
  ]);
  expect(sendMessage).not.toHaveBeenCalledWith(-1001, expect.stringContaining("could not be delivered"), expect.anything());
});

it.each(["saved-session", "other-session"])("keeps queued Telegram on the streaming restore when History requests %s", async path => {
  const { host, send, session, settings, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  settings.set(savedHistoryKey, [savedRecord(), { ...savedRecord(), id: "other-session", title: "Other" }]);
  await send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[0].value;
  expect(summary.input).toContain("Earlier prompt");
  summary.json({ type: "thread.started", thread_id: threadId });
  expect(session.pendingPrompt).toBeNull();
  expect(session.isStreaming).toBe(true);

  const text = "Telegram after the original restore";
  const queued = inject(text);
  await vi.advanceTimersByTimeAsync(800);
  postMessage.mockClear();
  await send("switch_session", { path });
  await vi.advanceTimersByTimeAsync(0);

  expect(sendMessage.mock.calls.map(([, message]) => message)).toEqual([]);
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Wait for this reply to finish"));
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({
    type: "state", data: { promptBlock: "restore", restoreActive: true },
  });
  expect(session.conversationId).toBe("saved-session");
  expect(session.isStreaming).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(summary.kill).not.toHaveBeenCalled();

  summary.json({ type: "turn.completed" });
  await queued;
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1][1].slice(0, 2)).toEqual(["exec", "resume"]);
  expect(spawn.mock.calls[1][1]).toContain(threadId);
  expect(spawn.mock.results[1].value.input).toBe(text);
  expect(postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "telegram_user_message"))
    .toEqual([expect.objectContaining({ text })]);
  expect(sendMessage).not.toHaveBeenCalled();
});

it.each(["abort", "failed launch", "failed summary", "timeout"])("does not deliver queued Telegram after restore %s", async outcome => {
  const { host, send, settings, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  settings.set(savedHistoryKey, [savedRecord()]);
  const gate = outcome === "failed launch" ? deferred<void>() : undefined;
  if (gate) vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async () => {
    await gate.promise;
    throw new Error("Fixture launch failure");
  });
  const preparation = gate ? undefined : pausePreparation();
  const restore = send("switch_session", { path: "saved-session" });
  if (preparation) await preparation.entered;
  const queued = inject("First queued prompt", "Second queued prompt");
  await vi.advanceTimersByTimeAsync(800);
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  expect(sendMessage).not.toHaveBeenCalled();

  if (outcome === "abort") await send("abort");
  if (gate) gate.resolve();
  preparation?.resume();
  await restore;
  const summary = spawn.mock.results[0]?.value;
  if (outcome === "failed summary") summary.json({ type: "turn.failed" });
  if (outcome === "timeout") {
    await vi.advanceTimersByTimeAsync(119_199);
    expect(sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  await queued;
  expect(spawn).toHaveBeenCalledTimes(outcome === "abort" || outcome === "failed launch" ? 0 : 1);
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  expect(sendMessage).toHaveBeenCalledTimes(2);
  for (const [, text, opts] of sendMessage.mock.calls) {
    expect(text).toContain("could not be delivered");
    expect(text).toContain(outcome === "timeout" ? "still being restored" : "restore did not finish");
    expect(opts).toMatchObject({ message_thread_id: 200 });
  }
  if (outcome !== "timeout") {
    expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { promptBlock: "restore", restoreActive: false } });
    if (outcome !== "abort") expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "process_exit", detail: expect.stringContaining("Reopen the saved conversation or start a new conversation"),
    }));
    await send("prompt", { text: "Retain the unsent draft" });
    expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "restore" });
    expect(spawn).toHaveBeenCalledTimes(outcome === "abort" || outcome === "failed launch" ? 0 : 1);
  } else {
    expect(summary.kill).not.toHaveBeenCalled();
    summary.json({ type: "turn.completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);
  }
});

it("cancels waiting Telegram delivery when the webview interrupts a running summary", async () => {
  const { host, send, settings, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[0].value;
  expect(summary.input).toContain("Earlier prompt");
  summary.json({ type: "thread.started", thread_id: threadId });
  const delivery = inject("Do not deliver after Stop");
  await vi.advanceTimersByTimeAsync(800);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();

  await send("interrupt");
  summary.json({ type: "turn.completed" });
  await delivery;
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(summary.kill).toHaveBeenCalledWith("SIGTERM");
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "telegram_user_message" }));
  expect(sendMessage).toHaveBeenCalledWith(-1001, expect.stringContaining("restore did not finish"), { message_thread_id: 200 });
});

it.each(["interrupt", "stop", "new_conversation", "terminal failure"])("clears a real Telegram stream on %s without sending Done", async action => {
  const { host, send } = panel("gpt-6.3-astra");
  const { bridge, inject, sendMessage, sendChatAction, topics } = await offlineBridge(host);
  vi.spyOn(topics, "getTopicForSession").mockImplementation(id => id === "test" ? 200 : undefined);
  bridge.setStreamingGranularity("throttled");
  const clear = vi.spyOn(bridge, "clearStreamingState");
  const edit = vi.spyOn(TelegramApi.prototype, "editMessageText")
    .mockResolvedValue({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  await send("launch_gsd");
  await inject("Telegram reply to interrupt");
  const child = spawn.mock.results[0].value;
  expect(child.input).toBe("Telegram reply to interrupt");
  child.json({ type: "item.completed", item: { type: "agent_message", text: "Unfinished reply" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenCalledTimes(1); // The streaming placeholder.
  expect(sendChatAction).toHaveBeenCalledTimes(1);
  if (action === "terminal failure") child.json({ type: "turn.failed" });
  else await send(action);
  child.json({ type: "turn.completed" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sendChatAction).toHaveBeenCalledTimes(1);
  if (action === "terminal failure") {
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0][2]).toMatch(/failed.*retry/is);
    expect(edit.mock.calls[0][2]).not.toMatch(/Done|Codex/i);
  } else {
    expect(clear).toHaveBeenCalledExactlyOnceWith("test");
    expect(edit).not.toHaveBeenCalled();
  }
  expect(sendMessage).not.toHaveBeenCalledWith(-1001, expect.stringContaining("Done"), expect.anything());
});

it("still interrupts an ordinary webview reply for a Telegram prompt", async () => {
  const { host, send } = panel("gpt-6.3-astra");
  const { inject } = await offlineBridge(host);
  await send("prompt", { text: "Ordinary webview prompt" });
  const first = spawn.mock.results[0].value;
  expect(first.input).toBe("Ordinary webview prompt");
  first.json({ type: "thread.started", thread_id: threadId });
  const delivery = inject("Ordinary Telegram prompt");
  await vi.advanceTimersByTimeAsync(800);
  await delivery;
  expect(first.kill).toHaveBeenCalledWith("SIGTERM");
  expect(spawn.mock.calls[1][1]).toContain(threadId);
  expect(spawn.mock.results[1].value.input).toBe("Ordinary Telegram prompt");
});

it("launches the newly selected idle backend for Telegram without a prior webview prompt", async () => {
  const { host, send } = panel("gpt-6.3-astra");
  const { inject } = await offlineBridge(host);
  const cwd = `${process.cwd()}/fixture project`;
  await send("launch_gsd", { cwd });
  await send("set_model", selectClaude);
  const delivery = inject("Telegram on the new backend");
  await vi.advanceTimersByTimeAsync(60_000);
  await delivery;
  expect(spawn.mock.calls.map(([command]) => command)).toEqual(["claude"]);
  expect(spawn.mock.calls[0][2].cwd).toBe(cwd);
  expect(spawn.mock.results[0].value.input).toContain("Telegram on the new backend");
});

it("does not reroute a queued Telegram prompt when the conversation switches during interruption", async () => {
  const { host, send, settings } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("prompt", { text: "Old conversation" });
  const first = spawn.mock.results[0].value;
  const delivery = inject("Telegram for the old conversation");
  await vi.advanceTimersByTimeAsync(0);
  expect(first.kill).toHaveBeenCalled();

  await send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[1].value;
  expect(summary.input).toContain("Earlier prompt");
  await vi.advanceTimersByTimeAsync(800);
  await delivery;
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(summary.kill).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledWith(-1001, expect.stringContaining("conversation changed"), { message_thread_id: 200 });
});

it("allows a History switch during an ordinary stream", async () => {
  const { send, session, settings } = panel("gpt-6.3-astra");
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("prompt", { text: "Ordinary webview prompt" });
  const original = spawn.mock.results[0].value;
  expect(session.isStreaming).toBe(true);

  await send("switch_session", { path: "saved-session" });
  expect(original.kill).toHaveBeenCalledWith("SIGTERM");
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.results[1].value.input).toContain("Earlier prompt");
});

it("acknowledges a busy History switch and allows a same-view retry", async () => {
  const { send, session, settings, postMessage } = panel("gpt-6.3-astra");
  settings.set(savedHistoryKey, [savedRecord()]);
  const switchHistory = () => send("switch_session", { path: "saved-session" });
  const promptGate = pausePreparation();
  const prompt = send("prompt", { text: "Original prompt" });
  await promptGate.entered;
  try {
    postMessage.mockClear();
    await switchHistory();
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Wait for this reply to finish"));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "state", data: { promptBlock: null, restoreActive: false },
    });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    promptGate.resume();
    await prompt;
  }

  expect(spawn).toHaveBeenCalledTimes(1);
  const original = spawn.mock.results[0].value;
  expect(original.input).toBe("Original prompt");
  original.json({ type: "thread.started", thread_id: threadId });
  original.json({ type: "turn.completed" });
  expect(session.isStreaming).toBe(false);

  const restoreGate = pausePreparation();
  const restore = switchHistory();
  await restoreGate.entered;
  try {
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "session_switched", state: expect.objectContaining({ sessionId: "saved-session", restoreActive: true }),
    }));
    postMessage.mockClear();
    await switchHistory();
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "state", data: { promptBlock: "restore", restoreActive: true },
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    restoreGate.resume();
    await restore;
  }

  expect(spawn).toHaveBeenCalledTimes(2);
  const summary = spawn.mock.results[1].value;
  expect(summary.input).toContain("Earlier prompt");
  summary.json({ type: "turn.completed" });
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "state", data: { promptBlock: null, restoreActive: false },
  });
});

it("does not use an incomplete restored context for a later prompt", async () => {
  const { host, send, settings, postMessage } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[0].value;
  summary.json({ type: "thread.started", thread_id: threadId });
  summary.json({ type: "turn.failed" });
  await send("prompt", { text: "Do not send locally against the incomplete summary" });
  await inject("Do not send against the incomplete summary");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith(-1001, expect.stringContaining("restore did not finish"), { message_thread_id: 200 });

  await send("new_conversation");
  expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { promptBlock: null, restoreActive: false } });
  await inject("Use the new conversation instead");
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1][1]).not.toContain(threadId);
  expect(spawn.mock.results[1].value.input).toBe("Use the new conversation instead");
});

it.each(["interrupt", "stop", "failed summary"])("does not resume an incomplete summary after %s and unblocks only after a successful restore", async action => {
  const { send, session, settings, postMessage } = panel("gpt-6.3-astra");
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("switch_session", { path: "saved-session" });
  const summary = spawn.mock.results[0].value;
  const stale = session.provider!;
  summary.json({ type: "thread.started", thread_id: threadId });
  if (action === "failed summary") summary.json({ type: "turn.failed" });
  else await send(action);
  summary.json({ type: "turn.completed" });
  stale.emit("agent_end", { costUsd: 99 });
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cost_update", turnCost: 99 }));
  postMessage.mockClear();
  await send("ready");
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: "restore" }) }));
  await send("set_model", { modelId: "gpt-6.3-other", provider: "OpenAI" });
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "state", data: expect.objectContaining({ promptBlock: null }) }));
  await send("prompt", { text: "No incomplete thread" });
  expect(postMessage).toHaveBeenCalledWith({ type: "prompt_blocked", reason: "restore" });
  expect(spawn).toHaveBeenCalledTimes(1);

  await send("switch_session", { path: "saved-session" });
  expect(spawn.mock.calls[1][1]).not.toContain("resume");
  expect(spawn.mock.calls[1][1]).not.toContain(threadId);
  const restoredThread = "ef26e303-b164-40f5-9676-74c4ccd69cee";
  const restored = spawn.mock.results[1].value;
  restored.json({ type: "thread.started", thread_id: restoredThread });
  restored.json({ type: "turn.completed" });
  expect(postMessage).toHaveBeenCalledWith({ type: "state", data: { promptBlock: null, restoreActive: false } });
  await send("prompt", { text: "Use restored thread" });
  expect(spawn.mock.calls[2][1]).toContain(restoredThread);
  expect(spawn.mock.results[2].value.input).toBe("Use restored thread");
});

it("keeps the original conversation usable if the requested history record is missing", async () => {
  const { send, postMessage, session } = panel("gpt-6.3-astra");
  await send("prompt", { text: "Original thread" });
  const first = spawn.mock.results[0].value;
  first.json({ type: "thread.started", thread_id: threadId });
  first.json({ type: "turn.completed" });
  const originalId = session.conversationId;
  await send("switch_session", { path: "not-found" });
  expect(postMessage).toHaveBeenCalledWith({ type: "session_list_error", message: "Session not found" });
  expect(session.conversationId).toBe(originalId);
  await send("prompt", { text: "Continue original thread" });
  expect(spawn.mock.calls[1][1]).toContain(threadId);
});

it("does not launch a newly selected backend through Telegram after an explicit stop", async () => {
  const { host, send } = panel("gpt-6.3-astra");
  const { inject, sendMessage } = await offlineBridge(host);
  await send("launch_gsd");
  await send("set_model", selectClaude);
  await send("stop");
  const delivery = inject("Do not launch a stopped backend");
  await vi.advanceTimersByTimeAsync(60_000);
  await delivery;
  expect(spawn).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledWith(-1001, expect.stringContaining("session is not running"),
    expect.objectContaining({ message_thread_id: 200 }));
});

it.each([false, true])("uses approved CLI paths for ready discovery and launch (user paths: %s)", async (configured) => {
  const paths = { claudeCodePath: "C:/User Tools/claude.exe", codexPath: "C:/User Tools/codex.exe" };
  inspect.mockImplementation(key => {
    if (key !== "claudeCodePath" && key !== "codexPath") return undefined;
    return {
      globalValue: configured ? paths[key] : undefined,
      workspaceValue: `C:/Workspace/${key}.exe`,
      workspaceFolderValue: `C:/Workspace/Folder/${key}.exe`,
    };
  });
  const claude = configured ? paths.claudeCodePath : "claude";
  const codex = configured ? paths.codexPath : "codex";
  const { send } = panel("gpt-6.3-astra");
  await send("ready");
  await send("prompt", { text: "Codex hello" });
  spawn.mock.results[0].value.json({ type: "turn.completed" });
  await send("set_model", selectClaude);
  await send("prompt", { text: "Claude hello" });
  expect(vi.mocked(discoverModels).mock.calls).toEqual([[claude, codex]]);
  expect(spawn.mock.calls.map(([executable]) => executable)).toEqual([codex, claude]);
});

it.each([
  ["direct", false], ["restart button", false], ["Telegram restart", false],
  ["direct", true], ["restart button", true], ["Telegram restart", true],
] as const)("resumes the Codex thread on retry via %s (path corrected: %s)", async (retry, corrected) => {
  const { host, postMessage, send, session } = panel("gpt-6.3-astra");
  const cwd = `${process.cwd()}/fixture project`;
  const initialPath = "C:/User Tools/old codex.exe";
  let approvedPath = initialPath;
  inspect.mockImplementation(key => key === "codexPath"
    ? { globalValue: approvedPath, workspaceValue: "C:/Workspace/codex.exe" } : undefined);
  const telegram = retry === "Telegram restart" ? await offlineBridge(host) : undefined;
  if (telegram) vi.spyOn(TelegramApi.prototype, "editMessageText")
    .mockResolvedValue({ message_id: 1, chat: { id: -1001, type: "supergroup" } });
  await send("launch_gsd", { cwd });
  await send("prompt", { text: "first" });
  expect(spawn.mock.calls[0][0]).toBe(initialPath);
  const provider = session.provider;
  const first = spawn.mock.results[0].value;
  first.json({ type: "thread.started", thread_id: threadId });
  first.json({ type: "item.completed", item: { type: "agent_message", text: "Incomplete" } });
  first.json({ type: "turn.failed" });
  first.emit("close", 1, null);
  expect(session.isStreaming).toBe(false);
  if (corrected) approvedPath = "C:/User Tools/corrected codex.exe";
  if (retry === "restart button") await send("launch_gsd");
  if (telegram) await telegram.inject("/restart");
  if (retry !== "direct") {
    const statuses = postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "process_status");
    expect(statuses.at(-1)).toEqual({ type: "process_status", status: "running" });
  }
  if (telegram) await telegram.inject("retry");
  else await send("prompt", { text: "retry" });
  expect(spawn.mock.calls[1][0]).toBe(approvedPath);
  expect(spawn.mock.calls[1][2].cwd).toBe(cwd);
  expect(spawn.mock.calls[1][1].slice(0, 2)).toEqual(["exec", "resume"]);
  expect(spawn.mock.calls[1][1]).toContain(threadId);
  expect(session.provider).toBe(provider);
  const second = spawn.mock.results[1].value;
  second.json({ type: "item.completed", item: { type: "agent_message", text: "Completed" } });
  second.json({ type: "turn.completed" });
  expect(session.conversationMessages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["Completed"]);
  expect(postMessage.mock.calls.map(([message]) => message).filter(message => message.type === "process_exit"))
    .toEqual([expect.objectContaining({ detail: expect.stringMatching(/Codex.*[Rr]estart.*resend/) })]);
});

it.each(["launch", "prompt"])("reports a %s rejection without stranding the model switch", async (phase) => {
  const method = phase === "launch" ? "start" : "prompt";
  vi.spyOn(CodexProvider.prototype, method).mockRejectedValueOnce(new Error(`${phase} failed`));
  const { postMessage, send, session } = panel("gpt-6.3-astra");
  await send("prompt", { text: "first" });
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "process_exit", detail: expect.stringContaining(`${phase} failed`),
  }));
  expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "voice_error" }));
  expect(spawn).not.toHaveBeenCalled();
  await send("set_model", selectClaude);
  expect(session.selectedBackend).toBe("claude-code");
});

it.each(["webview", "Telegram", "history"])("rejects model changes during %s prompt preparation", async (source) => {
  const { host, send, session, settings } = panel("gpt-6.3-astra");
  await send("launch_gsd");
  if (source === "Telegram") await host["getOrCreateTopicManager"]();
  if (source === "history") settings.set(savedHistoryKey, [savedRecord()]);
  const gate = pausePreparation();
  const prompt = source === "webview" ? send("prompt", { text: "webview" })
    : source === "history" ? send("switch_session", { path: "saved-session" })
      : host["bridge"]!["resolveSession"]("test")!.client!.prompt("Telegram");
  await gate.entered;
  await send("set_model", selectClaude);
  gate.resume();
  await prompt;
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("switching models"));
  expect(session.selectedBackend).toBe("codex");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.results[0].value.input).toContain(source === "history" ? "Earlier prompt" : source);
});

it.each([false, true])("guards an implicit async launch (abort: %s)", async (abort) => {
  const started = deferred<void>();
  const resume = deferred<void>();
  vi.spyOn(CodexProvider.prototype, "start").mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
  });
  const { postMessage, send, session } = panel("gpt-6.3-astra");
  const prompt = send("prompt", { text: "original prompt" });
  await started.promise;
  await send("set_model", selectClaude);
  const beforeAbort = session.selectedBackend;
  if (abort) {
    await send("abort");
    await send("set_model", selectClaude);
  }
  resume.resolve();
  await prompt;
  expect(beforeAbort).toBe("codex");
  expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("switching models"));
  if (abort) {
    expect(session.selectedBackend).toBe("claude-code");
    expect(spawn).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "agent_end" }));
  } else {
    expect(session.selectedBackend).toBe("codex");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.results[0].value.input).toBe("original prompt");
  }
});

it("starts cost tracking at zero when switching to a saved conversation", async () => {
  const { host, send, session, settings, postMessage } = panel("gpt-6.3-astra");
  const status = vi.fn();
  host.onStatusUpdate(status);
  settings.set(savedHistoryKey, [savedRecord()]);
  await send("launch_gsd");
  session.provider!.emit("agent_end", { durationMs: 1, costUsd: 0.75 });
  await send("switch_session", { path: "saved-session" });
  const resetStatus = status.mock.lastCall?.[0];
  session.provider!.emit("agent_end", { durationMs: 1, costUsd: 0.0625 });
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: "cost_update", turnCost: 0.0625, cumulativeCost: 0.0625,
  }));
  expect(resetStatus).toMatchObject({ cost: 0 });
});
