import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexProvider } from "./CodexProvider";

const { spawn, nativeSpawn, mergeShellEnv } = vi.hoisted(() => ({
  spawn: vi.fn(), nativeSpawn: vi.fn(), mergeShellEnv: vi.fn(),
}));
vi.mock("cross-spawn", () => ({ default: spawn }));
vi.mock("child_process", () => ({ spawn: nativeSpawn }));
vi.mock("../shell-env", () => ({
  resolveShellEnv: async () => ({}),
  mergeShellEnv,
  getKnownBinDirs: () => [],
}));

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
  input = "";

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk) => { this.input += chunk; });
  }

  json(event: object) {
    this.stdout.write(JSON.stringify(event) + "\n");
  }
}

const cwd = "C:/Project With Spaces";
let binDir: string;
let bin: string;
beforeAll(async () => {
  binDir = await fs.mkdtemp(join(tmpdir(), "Codex fixtures "));
  bin = join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
  await fs.writeFile(bin, "", { mode: 0o755 });
});
afterAll(() => fs.rm(binDir, { recursive: true, force: true }));
const threadId = "98765900-2dd0-4fa0-a819-5cece199124a";
const launchFlags = ["--json", "--dangerously-bypass-approvals-and-sandbox"];

let children: FakeChild[];
let provider: CodexProvider;
let errors: ReturnType<typeof vi.fn<(error: Error) => void>>;

beforeEach(async () => {
  children = [];
  const makeChild = () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  spawn.mockReset().mockImplementation(makeChild);
  nativeSpawn.mockReset().mockImplementation(makeChild);
  mergeShellEnv.mockReset().mockReturnValue({});
  provider = new CodexProvider(bin);
  errors = vi.fn();
  provider.on("error", errors);
  await provider.start(cwd);
});

function callArgs(index: number): string[] {
  return (spawn.mock.calls[index] ?? nativeSpawn.mock.calls[index])[1];
}

function finish(child: FakeChild) {
  child.json({ type: "turn.completed" });
  child.emit("close", 0, null);
}

describe("CodexProvider", () => {
  it("launches a spaced CLI path through cross-spawn without shell mode", async () => {
    await provider.prompt("test");
    expect(nativeSpawn).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledWith(bin, expect.any(Array), expect.objectContaining({ cwd, windowsHide: true }));
    expect(spawn.mock.calls[0][2]).not.toHaveProperty("shell");
    finish(children[0]);
  });

  it("launches the absolute Codex executable from the merged PATH", async () => {
    const win = process.platform === "win32";
    const nativeBin = win ? join(binDir, "codex.exe") : bin;
    if (nativeBin !== bin) await fs.writeFile(nativeBin, "");
    const env = win ? {
      Path: `;C:bin;\\relative-to-drive;"${cwd}/";${binDir};`,
      PATHEXT: ".EXE;.CMD",
      PathExt: ".CMD;.EXE",
      NODE_ENV: "test",
    } : { PATH: binDir, PATHEXT: ".EXE;.CMD", NODE_ENV: "test" };
    mergeShellEnv.mockReturnValue(env);
    const searchProvider = new CodexProvider();
    await searchProvider.start(cwd);
    await searchProvider.prompt("test");
    const expectedEnv = win ? {
      PATH: binDir, PATHEXT: ".EXE;.CMD", NODE_ENV: "test", NoDefaultCurrentDirectoryInExePath: "1",
    } : env;
    expect(spawn).toHaveBeenCalledExactlyOnceWith(nativeBin, expect.any(Array),
      expect.objectContaining({ cwd, env: expectedEnv }));
    finish(children[0]);
  });

  it("rejects a missing Codex executable without spawning", async () => {
    const searchProvider = new CodexProvider();
    await expect(searchProvider.prompt("test")).rejects.toThrow("Codex CLI not found");
    expect(spawn).not.toHaveBeenCalled();
    expect(searchProvider.isRunning()).toBe(false);
  });

  it("uses the same reasoning config key without conflating effort values", async () => {
    const efforts = ["xhigh", "max", "ultra", "persistent"];
    const tokens: string[][] = [];
    for (const [index, effort] of efforts.entries()) {
      provider.effort = effort;
      await provider.prompt("test");
      const args = callArgs(index);
      const prefix = index === 0 ? ["exec"] : ["exec", "resume"];
      expect(args.slice(0, prefix.length)).toEqual(prefix);
      if (index > 0) expect(args).toContain(threadId);
      const config = args.indexOf("-c");
      tokens.push(args.slice(config, config + 2));
      const child = children[index];
      child.json({ type: "thread.started", thread_id: threadId });
      finish(child);
    }
    expect(tokens).toEqual(efforts.map((effort) => ["-c", `model_reasoning_effort="${effort}"`]));
  });

  it("keeps images, model options, session ID and stdin prompt unambiguous", async () => {
    provider.model = "test-model";
    const prompt = "line one & two\nline three";
    const images = [
      { mimeType: "image/png", data: "AA==" },
      { mimeType: "image/jpeg", data: "AQ==" },
    ];
    for (const prefix of [["exec"], ["exec", "resume"]]) {
      const index = children.length;
      await provider.prompt(prompt, images);
      const args = callArgs(index);
      const firstImage = args[args.indexOf("-i") + 1];
      const secondImage = args[args.lastIndexOf("-i") + 1];
      const child = children[index];
      try {
        expect(basename(firstImage)).toMatch(/\.png$/);
        expect(basename(secondImage)).toMatch(/\.jpeg$/);
        expect(await fs.readFile(firstImage)).toEqual(Buffer.of(0));
        expect(await fs.readFile(secondImage)).toEqual(Buffer.of(1));
        expect(args).toEqual([
          ...prefix, ...launchFlags, "--model", "test-model",
          "-i", firstImage, "-i", secondImage, "--", ...(index ? [threadId] : []), "-",
        ]);
        expect(child.input).toBe(prompt);
        expect(child.stdin.writableEnded).toBe(true);
      } finally {
        child.json({ type: "thread.started", thread_id: threadId });
        finish(child);
      }
    }
  });

  it("reports turn.failed immediately and only once", async () => {
    const ended = vi.fn();
    provider.on("agent_end", ended);
    await provider.prompt("test");
    const child = children[0];
    child.json({ type: "error", message: "private diagnostic" });
    expect(errors).not.toHaveBeenCalled();
    child.json({ type: "turn.failed", error: { message: "private diagnostic" } });
    expect(errors).toHaveBeenCalledExactlyOnceWith(new Error("Codex turn failed"));
    child.emit("close", 1, null);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(ended).not.toHaveBeenCalled();
  });

  it("does not fail a turn when Codex recovers from a stream error", async () => {
    const ended = vi.fn();
    provider.on("agent_end", ended);
    await provider.prompt("test");
    const child = children[0];
    child.json({ type: "error", message: "Reconnecting..." });
    finish(child);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it("does not log raw CLI stdout or stderr diagnostics", async () => {
    const logs = vi.fn();
    provider.on("log", logs);
    await provider.prompt("test");
    const child = children[0];
    child.stderr.write("private diagnostic");
    child.stdout.write("private diagnostic\n");
    child.json({ type: "private diagnostic" });
    finish(child);
    expect(logs.mock.calls.flat().join("\n")).not.toContain("private diagnostic");
  });

  it("preserves the new child's stream and thread when the previous child closes late", async () => {
    const initialized = vi.fn();
    provider.on("system_init", initialized);
    await provider.prompt("first");
    const previous = children[0];
    previous.json({ type: "thread.started", thread_id: threadId });
    previous.json({ type: "turn.completed" });

    await provider.prompt("second");
    const current = children[1];
    expect(callArgs(1)).toContain(threadId);
    const resumed = JSON.stringify({ type: "thread.started", thread_id: threadId });
    current.stdout.write(resumed.slice(0, 18));
    previous.json({ type: "thread.started", thread_id: "stale-thread" });
    previous.emit("error", new Error("late error"));
    previous.emit("close", 1, null);
    expect(provider.isRunning()).toBe(true);
    current.stdout.write(resumed.slice(18) + "\n");
    finish(current);

    expect(initialized.mock.calls.map(([info]) => info.sessionId)).toEqual([threadId, threadId]);
    expect(errors).not.toHaveBeenCalled();
    await provider.prompt("third");
    expect(callArgs(2)).toContain(threadId);
    finish(children[2]);
  });
});
