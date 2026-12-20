import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeProvider } from "./ClaudeCodeProvider";

const { spawn, mergeShellEnv } = vi.hoisted(() => ({ spawn: vi.fn(), mergeShellEnv: vi.fn() }));
vi.mock("cross-spawn", () => ({ default: spawn }));
vi.mock("../shell-env", () => ({
  resolveShellEnv: async () => ({}),
  mergeShellEnv,
  getKnownBinDirs: () => [],
}));

let binDir: string;
let bin: string;
beforeAll(() => {
  binDir = mkdtempSync(join(tmpdir(), "Claude Code fixtures "));
  bin = join(binDir, process.platform === "win32" ? "claude.cmd" : "claude");
  writeFileSync(bin, "", { mode: 0o755 });
});
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

const SESSION_ID = "cf70de0f-1c21-4e91-ab3c-0dca4e9b3656";
const CLEARED_SESSION_ID = "11f80de1-1c21-4e91-ab3c-0dca4e9b3656";
const MODEL = "claude-sonnet-4-6";
const SUCCESS = { type: "result", subtype: "success", duration_ms: 1 };

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new Writable({ write: (_chunk, _encoding, done) => done() });
  readonly exitCode = null;
  readonly signalCode = null;
  readonly kill = vi.fn(() => true);

  send(event: object) {
    this.stdout.write(JSON.stringify(event) + "\n");
  }

  init(sessionId = SESSION_ID, version = "2.1.353") {
    this.send({ type: "system", subtype: "init", session_id: sessionId, model: MODEL, claude_code_version: version });
  }
}

function setup(command = bin) {
  const child = new FakeChild();
  spawn.mockReturnValueOnce(child);
  const provider = new ClaudeCodeProvider(command);
  const init = vi.fn();
  provider.on("system_init", init);
  return { child, provider, init };
}

beforeEach(() => {
  spawn.mockReset();
  mergeShellEnv.mockReset().mockReturnValue({});
});

describe("ClaudeCodeProvider", () => {
  it("counts Claude costs once and uses the current model window after resume", async () => {
    const { child, provider } = setup();
    const end = vi.fn();
    provider.on("agent_end", end);
    const result = { ...SUCCESS, session_id: SESSION_ID };
    await provider.prompt("first");
    child.init();
    child.send({ ...result, total_cost_usd: 0.125 });
    await provider.prompt("next");
    child.send({ ...result, total_cost_usd: 0.25 });
    const resumed = new FakeChild();
    spawn.mockReturnValueOnce(resumed);
    provider.model = "claude-opus-5-5";
    const next = provider.prompt("new model");
    await Promise.resolve();
    expect(child.stdin.writableEnded).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit("close", 0, null);
    await next;
    expect(spawn.mock.calls[1][1].slice(7)).toEqual(["--model", "claude-opus-5-5", "--resume", SESSION_ID]);
    resumed.send({ type: "system", subtype: "init", session_id: SESSION_ID, model: provider.model, claude_code_version: "2.1.353" });
    resumed.send({ ...result, total_cost_usd: 0.75, modelUsage: {
      [MODEL]: { outputTokens: 8, contextWindow: 200000 },
      "claude-opus-5-5": { outputTokens: 4, contextWindow: 1000000 },
    } });
    expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.125, 0.125, 0.5]);
    expect(end.mock.calls[2][0]).toMatchObject({ contextWindow: 1000000, usage: { output: 12 } });
    provider.resetSession();
    const fresh = new FakeChild();
    spawn.mockReturnValueOnce(fresh);
    await provider.prompt("reset");
    fresh.init();
    fresh.send({ ...result, total_cost_usd: 1 });
    expect(end.mock.calls[3][0].costUsd).toBe(1);
  });

  it("resumes the new session after /clear emits a changed init", async () => {
    const { child, provider, init } = setup();
    const resumed = new FakeChild();
    spawn.mockReturnValueOnce(resumed);
    const end = vi.fn();
    provider.on("agent_end", end);
    await provider.prompt("first");
    child.init();
    child.send({ ...SUCCESS, session_id: SESSION_ID, total_cost_usd: 0.25 });

    await provider.prompt("/clear");
    child.init(CLEARED_SESSION_ID);
    child.send({ ...SUCCESS, session_id: CLEARED_SESSION_ID, total_cost_usd: 0 });
    await provider.prompt("after clear");
    child.init(CLEARED_SESSION_ID);
    child.send({ ...SUCCESS, session_id: CLEARED_SESSION_ID, total_cost_usd: 0.5 });

    provider.effort = "high";
    const next = provider.prompt("resume cleared session");
    await Promise.resolve();
    child.emit("close", 0, null);
    await next;
    expect(spawn.mock.calls[1][1].slice(7)).toEqual(["--effort", "high", "--resume", CLEARED_SESSION_ID]);
    expect(init.mock.calls.map(([event]) => event.sessionId)).toEqual([SESSION_ID, CLEARED_SESSION_ID]);
    expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.25, 0, 0.5]);
  });

  it.each([
    { version: "2.1.276", resumedCost: 0.5 },
    { version: "2.1.277", resumedCost: 0.25 },
    { version: undefined, resumedCost: 0.25 },
    { version: "unrecognized", resumedCost: 0.25 },
  ])("uses the correct resumed cost ledger for CLI version $version", async ({ version, resumedCost }) => {
    const { child, provider } = setup();
    const resumed = new FakeChild();
    spawn.mockReturnValueOnce(resumed);
    const end = vi.fn();
    provider.on("agent_end", end);
    const result = { ...SUCCESS, session_id: SESSION_ID };
    const resumedInit = { type: "system", subtype: "init", session_id: SESSION_ID, model: MODEL, claude_code_version: version };
    await provider.prompt("first");
    child.send(resumedInit);
    child.send({ ...result, total_cost_usd: 0.25 });

    provider.effort = "high";
    const next = provider.prompt("resumed");
    await Promise.resolve();
    child.emit("close", 0, null);
    await next;
    resumed.send(resumedInit);
    resumed.send({ ...result, total_cost_usd: 0.5 });
    await provider.prompt("same child");
    resumed.send(resumedInit);
    resumed.send({ ...result, total_cost_usd: 0.625 });
    expect(spawn.mock.calls[1][1].slice(7)).toEqual(["--effort", "high", "--resume", SESSION_ID]);
    expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.25, resumedCost, 0.125]);
  });

  it("uses a validated result session ID and resets the cost baseline when it changes", async () => {
    const { child, provider } = setup();
    spawn.mockReturnValueOnce(new FakeChild());
    const end = vi.fn();
    provider.on("agent_end", end);
    await provider.prompt("first");
    child.init();
    child.send({ ...SUCCESS, session_id: SESSION_ID, total_cost_usd: 0.25 });
    await provider.prompt("new session");
    child.send({ ...SUCCESS, session_id: CLEARED_SESSION_ID, total_cost_usd: 0.75 });
    await provider.prompt("ignore malformed ID");
    child.send({ ...SUCCESS, session_id: CLEARED_SESSION_ID + "\n", total_cost_usd: 0.875 });
    expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.25, 0.75, 0.125]);

    provider.model = "opus";
    const next = provider.prompt("after settings change");
    await Promise.resolve();
    child.emit("close", 0, null);
    await next;
    expect(spawn.mock.calls[1][1].slice(7)).toEqual(["--model", "opus", "--resume", CLEARED_SESSION_ID]);
  });

  it("does not resume a cleared session or use a conversation ID as a session ID", async () => {
    const { child, provider } = setup();
    spawn.mockReturnValueOnce(new FakeChild());
    const end = vi.fn();
    provider.on("agent_end", end);
    await provider.prompt("first");
    child.init();
    child.send({ ...SUCCESS, session_id: SESSION_ID, total_cost_usd: 0.25 });
    await provider.prompt("/clear");
    child.send({ type: "conversation_reset", session_id: SESSION_ID, new_conversation_id: CLEARED_SESSION_ID,
      uuid: "22f80de1-1c21-4e91-ab3c-0dca4e9b3656" });
    child.send({ ...SUCCESS, session_id: SESSION_ID, total_cost_usd: 0 });

    provider.effort = "high";
    const next = provider.prompt("after reset");
    await Promise.resolve();
    child.emit("close", 0, null);
    await next;
    expect(spawn.mock.calls[1][1].slice(7)).toEqual(["--effort", "high"]);
    expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.25, undefined]);
  });

  it("ignores startup hooks and malformed metadata until a valid init", async () => {
    const { child, provider, init } = setup();
    await provider.prompt("test");

    child.send({ type: "system", subtype: "hook_started", session_id: SESSION_ID });
    child.send({ type: "system", subtype: "init", session_id: SESSION_ID, model: " " });
    child.send({ type: "system", subtype: "init", session_id: "--continue", model: MODEL });
    child.send({ type: "system", subtype: "init", session_id: SESSION_ID + "\n", model: MODEL });
    expect(init).not.toHaveBeenCalled();

    child.init();
    child.init();
    expect(init).toHaveBeenCalledExactlyOnceWith({ sessionId: SESSION_ID, model: MODEL });
  });

  it("skips non-array message content without dropping subsequent valid blocks", async () => {
    const { child, provider } = setup();
    const text = vi.fn();
    const toolResult = vi.fn();
    provider.on("message_chunk", text);
    provider.on("tool_result", toolResult);
    await provider.prompt("test");

    child.send({ type: "assistant", message: { content: null } });
    child.send({ type: "user", message: { content: { type: "tool_result" } } });
    child.send({ type: "user", message: { content: "plain text" } });
    child.send({ type: "assistant", message: { content: [null, { type: "text", text: "ok" }] } });
    child.send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }] } });

    expect(text).toHaveBeenCalledExactlyOnceWith("ok");
    expect(toolResult).toHaveBeenCalledExactlyOnceWith({ id: "tool-1", content: "ok", isError: false });
  });

  it.each([
    { subtype: "success", is_error: true },
    { subtype: "error_during_execution", is_error: false },
  ])("reports a failed result only once (%j)", async result => {
    const { child, provider } = setup();
    const error = vi.fn();
    const end = vi.fn();
    provider.on("error", error);
    provider.on("agent_end", end);
    await provider.prompt("test");

    child.send({ type: "result", ...result, result: "private CLI output" });
    child.send({ type: "result", ...result });
    child.emit("close", 1, null);

    expect(error).toHaveBeenCalledExactlyOnceWith(new Error("Claude Code reported a failed turn."));
    expect(end).not.toHaveBeenCalled();
  });

  it("reports an exit without a result even when the exit code is zero", async () => {
    const { child, provider } = setup();
    const error = vi.fn();
    provider.on("error", error);
    await provider.prompt("test");

    child.emit("close", 0, null);

    expect(error).toHaveBeenCalledTimes(1);
    expect(provider.isRunning()).toBe(false);
  });

  it("passes a spaced command path without shell mode or a permission policy change", async () => {
    const { provider } = setup();
    await provider.prompt("test");

    const [file, args, options] = spawn.mock.calls[0];
    expect(file).toBe(bin);
    expect(args).toContain("--dangerously-skip-permissions");
    expect(options).not.toHaveProperty("shell");
  });

  it("launches the absolute Claude executable from the merged PATH", async () => {
    const win = process.platform === "win32";
    const cwd = win ? "C:/Project With Spaces" : "/Project With Spaces";
    const env = win ? {
      pAtH: `;.;tools;C:\\PROJECT WITH SPACES\\.;${binDir};`,
      NODE_ENV: "test",
    } : { PATH: binDir, NODE_ENV: "test" };
    mergeShellEnv.mockReturnValue(env);
    const { provider } = setup("claude");
    await provider.start(cwd);
    await provider.prompt("test");
    const expectedEnv = win ? {
      PATH: binDir, NODE_ENV: "test", NoDefaultCurrentDirectoryInExePath: "1",
    } : env;
    expect(spawn).toHaveBeenCalledExactlyOnceWith(bin, expect.any(Array),
      expect.objectContaining({ cwd, env: expectedEnv }));
  });

  it("rejects a missing Claude executable without spawning", async () => {
    const { provider } = setup("claude");
    await expect(provider.prompt("test")).rejects.toThrow("Claude Code CLI not found");
    expect(spawn).not.toHaveBeenCalled();
    expect(provider.isRunning()).toBe(false);
  });

  it.each([
    { key: "model", expectedSettings: ["--model", "opus", "--effort", "medium"], value: "opus" },
    { key: "effort", expectedSettings: ["--model", "sonnet", "--effort", "high"], value: "high" },
    { key: "effort", expectedSettings: ["--model", "sonnet"], value: null },
  ] as const)("resumes the same session when $key changes to $value", async ({ key, expectedSettings, value }) => {
    const { child, provider } = setup();
    const replacement = new FakeChild();
    spawn.mockReturnValueOnce(replacement);
    provider.model = "sonnet";
    provider.effort = "medium";
    await provider.prompt("first");
    child.init();
    child.send({ type: "result", subtype: "success", duration_ms: 1 });
    await provider.prompt("unchanged");
    expect(spawn).toHaveBeenCalledTimes(1);

    provider[key] = value;
    const followUp = provider.prompt("with new settings");
    await Promise.resolve();
    expect(child.stdin.writableEnded).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.send({ type: "result", subtype: "success", duration_ms: 1 });
    child.emit("close", 0, null);
    await followUp;

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1][1].slice(7)).toEqual([...expectedSettings, "--resume", SESSION_ID]);
  });

  it.each([
    { key: "model", value: "opus", flag: "--model" },
    { key: "effort", value: "high", flag: "--effort" },
  ] as const)("bounds a hung shutdown when $key changes and lets the next prompt resume", async ({ key, value, flag }) => {
    vi.useFakeTimers();
    try {
      const { child, provider } = setup();
      const replacement = new FakeChild();
      spawn.mockReturnValueOnce(replacement);
      const error = vi.fn();
      const start = vi.fn();
      const end = vi.fn();
      const rejected = vi.fn();
      provider.on("error", error);
      provider.on("agent_start", start);
      provider.on("agent_end", end);
      await provider.prompt("first");
      child.init();
      child.send({ type: "result", subtype: "success", total_cost_usd: 0.25 });

      provider[key] = value;
      const blocked = provider.prompt("not sent").catch(rejected);
      await Promise.resolve();
      expect(child.stdin.writableEnded).toBe(true);
      expect(child.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/timed out.*retry/i) }));
      await blocked;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      expect(child.stdin.destroyed).toBe(true);
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(provider.isRunning()).toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);

      await provider.prompt("retry");
      child.emit("error", new Error("late error"));
      child.emit("close", 1, null);
      replacement.init();
      replacement.send({ type: "result", subtype: "success", total_cost_usd: 0.625 });
      expect(spawn.mock.calls[1][1].slice(7)).toEqual([flag, value, "--resume", SESSION_ID]);
      expect(start).toHaveBeenCalledTimes(2);
      expect(error).not.toHaveBeenCalled();
      expect(end.mock.calls.map(([stats]) => stats.costUsd)).toEqual([0.25, 0.375]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reuse session metadata or process events after reset", async () => {
    const { child, provider, init } = setup();
    const replacement = new FakeChild();
    spawn.mockReturnValueOnce(replacement);
    const error = vi.fn();
    const text = vi.fn();
    provider.on("error", error);
    provider.on("message_chunk", text);
    await provider.prompt("first");
    child.init();
    provider.resetSession();
    await provider.prompt("fresh session");

    child.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"stale"}]}}\n');
    child.emit("error", new Error("old child error"));
    child.emit("close", 1, null);
    replacement.init();

    expect(spawn.mock.calls[1][1]).not.toContain("--resume");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(init).toHaveBeenCalledTimes(2);
    expect(text).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(provider.isRunning()).toBe(true);
  });

  it("keeps raw CLI diagnostics out of logs and errors", async () => {
    const { child, provider } = setup();
    const error = vi.fn();
    const log = vi.fn();
    provider.on("error", error);
    provider.on("log", log);
    await provider.prompt("test");

    child.stdout.write("private CLI output\n");
    child.stderr.write("private CLI output\n");
    child.send({ type: "private CLI output" });
    child.emit("error", Object.assign(new Error("private CLI output"), { code: "ENOENT" }));
    child.emit("close", 1, null);

    expect(log.mock.calls.flat().join(" ")).not.toContain("private CLI output");
    expect(error).toHaveBeenCalledExactlyOnceWith(new Error("Claude Code CLI not found (ENOENT)."));
  });
});
