import type { ChildProcess } from "child_process";
import spawn from "cross-spawn";
import { createCliEnvironment, resolveCliExecutable } from "../cli-executable";
import { IAgentProvider, type AgentEndStats, type UsageInfo } from "./IAgentProvider";
import { resolveShellEnv } from "../shell-env";

// Claude uses a persistent stream-json process between prompts.

interface ClaudeSystemEvent {
  type: "system";
  subtype: string;
  session_id: unknown;
  claude_code_version?: unknown;
  model: string;
}

interface ClaudeConversationResetEvent {
  type: "conversation_reset";
  session_id: unknown;
  new_conversation_id: unknown;
}

interface ClaudeTextContent {
  type: "text";
  text: string;
}

interface ClaudeToolUseContent {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

interface ClaudeToolResultContent {
  type: "tool_result";
  tool_use_id: string;
  content: unknown;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface ClaudeAssistantEvent {
  type: "assistant";
  message: {
    content: Array<ClaudeTextContent | ClaudeToolUseContent>;
    usage?: ClaudeUsage;
  };
}

interface ClaudeUserEvent {
  type: "user";
  message: {
    content: ClaudeToolResultContent[];
  };
}

interface ClaudeModelUsageEntry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  contextWindow?: number;
}

interface ClaudeResultEvent {
  type: "result";
  subtype: string;
  session_id?: unknown;
  duration_ms?: number;
  is_error: boolean;
  total_cost_usd?: number;
  modelUsage?: Record<string, ClaudeModelUsageEntry>;
}

type ClaudeEvent = ClaudeSystemEvent | ClaudeConversationResetEvent | ClaudeAssistantEvent | ClaudeUserEvent | ClaudeResultEvent;

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const TOKEN_FIELDS = [
  ["input", "inputTokens"],
  ["output", "outputTokens"],
  ["cacheRead", "cacheReadInputTokens"],
  ["cacheWrite", "cacheCreationInputTokens"],
] as const;

function isSessionId(id: unknown): id is string {
  return typeof id === "string" && id.length === 36 && SESSION_ID_PATTERN.test(id);
}

function startsNewLedger(version: unknown): boolean {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split(".").map(Number);
  // Headless resume started restoring saved cost and usage totals in 2.1.277.
  return major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 277)));
}

class ClaudeShutdownTimeout extends Error {}

export class ClaudeTurnError extends Error {
  constructor(readonly stats: AgentEndStats) {
    super("Claude Code reported a failed turn.");
    this.name = "ClaudeTurnError";
  }
}

interface ClaudeProcess {
  child: ChildProcess;
  model: string | null;
  effort: string | null;
  closed: Promise<void>;
  initializedSessionId?: string;
  clearedSessionId?: string;
  resolvedModel?: string;
  usageOffset?: UsageInfo;
  turnPending: boolean;
}

function launchError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return new Error("Claude Code CLI not found (ENOENT).");
  if (code === "EACCES") return new Error("Claude Code CLI is not executable (EACCES).");
  return new Error("Could not start Claude Code.");
}

export class ClaudeCodeProvider extends IAgentProvider {
  private active: ClaudeProcess | null = null;
  private workingDir: string = process.cwd();
  private _model: string | null = null;
  private _effort: string | null = null;
  private sessionId: string | null = null;
  private sessionCost = 0;
  private sessionUsage: UsageInfo = {};
  private generation = 0;
  private sendQueue = Promise.resolve();

  constructor(private readonly claudePath: string = "claude") {
    super();
  }

  override get model(): string | null { return this._model; }
  override set model(value: string | null) { this._model = value; }

  override get effort(): string | null { return this._effort; }
  override set effort(value: string | null) { this._effort = value; }

  async start(workingDir: string): Promise<void> {
    this.workingDir = workingDir;
    // Process is spawned lazily on first prompt.
  }

  private async ensureProcess(generation: number): Promise<ClaudeProcess | null> {
    if (generation !== this.generation) return null;
    const active = this.active;
    if (active) {
      if (active.model === this._model && active.effort === this._effort) return active;
      await this.closeForSettingsChange(active, generation);
      if (generation !== this.generation) return null;
    }

    const shellEnv = await resolveShellEnv();
    if (generation !== this.generation) return null;
    const cwd = this.workingDir;
    const env = createCliEnvironment(cwd, shellEnv);

    const model = this._model;
    const effort = this._effort;
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (this.sessionId) args.push("--resume", this.sessionId);

    const executable = resolveCliExecutable(this.claudePath, env);
    if (!executable) throw Object.assign(new Error("Claude Code CLI not found"), { code: "ENOENT" });
    const child = spawn(executable, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const next: ClaudeProcess = {
      child, model, effort, turnPending: false,
      closed: new Promise<void>(resolve => child.once("close", () => resolve())),
    };
    this.active = next;

    let lineBuffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (this.active !== next) return;
      const lines = (lineBuffer + chunk).split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (this.active !== next) break;
        const trimmed = line.trim();
        if (trimmed) this.parseLine(next, trimmed);
      }
    });

    // Raw CLI output can contain prompt text or credentials.
    child.stderr!.resume();
    child.stdin!.on("error", () => this.failTurn(next, new Error("Could not send prompt to Claude Code.")));
    child.on("error", (error: Error) => {
      if (this.active !== next) return;
      this.failTurn(next, launchError(error));
      if (this.active === next) this.active = null;
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.active !== next) return;
      if (lineBuffer.trim()) this.parseLine(next, lineBuffer.trim());
      this.failTurn(next, new Error(`claude exited with code ${code}, signal ${signal}, before reporting a result`));
      if (this.active === next) this.active = null;
    });

    return next;
  }

  private async closeForSettingsChange(active: ClaudeProcess, generation: number): Promise<void> {
    // Give Claude time to flush the transcript, but do not strand the send queue.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), SHUTDOWN_TIMEOUT_MS); });
    try {
      active.child.stdin!.end();
      const closed = await Promise.race([active.closed.then(() => true), timeout]);
      if (closed || generation !== this.generation) return;
    } finally {
      clearTimeout(timer);
    }

    // Detach first so late output/close cannot report a second failure.
    if (this.active === active) this.active = null;
    const child = active.child;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    let terminated = child.exitCode !== null || child.signalCode !== null;
    try {
      if (!terminated) terminated = child.kill("SIGKILL");
    } catch {
      // Do not resume a transcript that another process may still be writing.
    }
    if (!terminated || active.turnPending) {
      this.updateSessionId(null);
    }
    // No agent_start was emitted for this prompt; reject it without emitting error.
    throw new ClaudeShutdownTimeout("Claude Code timed out while applying model settings. Retry your prompt.");
  }

  prompt(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    const generation = this.generation;
    const send = this.sendQueue.then(() => this.sendPrompt(generation, text, images));
    this.sendQueue = send.catch(() => {});
    return send;
  }

  private async sendPrompt(generation: number, text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    let active: ClaudeProcess | null;
    try {
      active = await this.ensureProcess(generation);
    } catch (error) {
      if (error instanceof ClaudeShutdownTimeout) throw error;
      throw launchError(error);
    }
    if (!active || this.active !== active) return;
    active.turnPending = true;
    this.emit("agent_start");
    if (this.active !== active) return;

    const content: Array<Record<string, unknown>> = [];
    if (text) content.push({ type: "text", text });
    for (const img of images ?? []) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: img.mimeType, data: img.data },
      });
    }
    const msg = JSON.stringify({ type: "user", message: { role: "user", content } });

    // Keep stdin open for later prompts. The callback also settles on write failure.
    await new Promise<void>(resolve => {
      active.child.stdin!.write(msg + "\n", "utf8", error => {
        if (error) this.failTurn(active, new Error("Could not send prompt to Claude Code."));
        resolve();
      });
    });
  }

  async abort(): Promise<void> {
    this.resetSession();
  }

  async stop(): Promise<void> {
    await this.abort();
  }

  isRunning(): boolean {
    return this.active !== null;
  }

  override resetSession(): void {
    const child = this.active?.child;
    this.active = null;
    this.updateSessionId(null);
    this.generation++;
    this.sendQueue = Promise.resolve();
    child?.stdin?.destroy();
    child?.kill("SIGTERM");
  }

  private failTurn(active: ClaudeProcess, error: Error): void {
    if (this.active !== active || !active.turnPending) return;
    active.turnPending = false;
    this.emit("error", error);
  }

  private updateSessionId(sessionId: string | null): void {
    if (sessionId === null || this.sessionId !== sessionId) {
      this.sessionCost = 0;
      this.sessionUsage = {};
      if (this.active) this.active.usageOffset = undefined;
    }
    this.sessionId = sessionId;
  }

  private updateUsage(active: ClaudeProcess, entries: ClaudeModelUsageEntry[]): UsageInfo | undefined {
    const usage: UsageInfo = {};
    for (const [key, field] of TOKEN_FIELDS) {
      const total = entries.reduce<number | undefined>((count, entry) => {
        const value = entry[field];
        return typeof value === "number" && Number.isFinite(value) && value >= 0 ? (count ?? 0) + value : count;
      }, undefined);
      if (total !== undefined) usage[key] = total + (active.usageOffset?.[key] ?? 0);
    }
    if (!Object.keys(usage).length) return undefined;
    // Partial results only replace counters the CLI reported.
    const totals = { ...this.sessionUsage, ...usage };
    this.sessionUsage = totals;
    return {
      input: totals.input ?? 0,
      output: totals.output ?? 0,
      cacheRead: totals.cacheRead ?? 0,
      cacheWrite: totals.cacheWrite ?? 0,
    };
  }

  private parseLine(active: ClaudeProcess, line: string): void {
    let event: ClaudeEvent;
    try {
      event = JSON.parse(line) as ClaudeEvent;
    } catch {
      return;
    }

    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "system":
        if (event.subtype === "init" && isSessionId(event.session_id) &&
            active.initializedSessionId !== event.session_id && active.clearedSessionId !== event.session_id &&
            typeof event.model === "string" && event.model.trim()) {
          if (!active.initializedSessionId && startsNewLedger(event.claude_code_version)) {
            this.sessionCost = 0;
            // Old CLIs report only this process's usage, even for a resumed session.
            if (this.sessionId === event.session_id) active.usageOffset = this.sessionUsage;
          }
          active.initializedSessionId = event.session_id;
          active.resolvedModel = event.model;
          this.updateSessionId(event.session_id);
          this.emit("system_init", { sessionId: event.session_id, model: event.model });
        }
        break;

      case "conversation_reset":
        // A conversation ID is not a CLI session ID. Wait for init or result to name the new session.
        if (isSessionId(event.session_id) && typeof event.new_conversation_id === "string" && event.new_conversation_id) {
          active.clearedSessionId = event.session_id;
          if (this.sessionId === event.session_id) this.updateSessionId(null);
        }
        break;

      case "assistant": {
        if (!Array.isArray(event.message?.content)) break;
        let hasText = false;
        for (const item of event.message.content) {
          if (item?.type === "text" && typeof item.text === "string") {
            hasText = true;
            this.emit("message_chunk", item.text);
          } else if (item?.type === "tool_use") {
            this.emit("tool_call", { name: item.name, input: item.input, id: item.id });
          }
        }
        if (hasText) {
          const u = event.message.usage;
          const usage = u ? {
            input: u.input_tokens,
            output: u.output_tokens,
            cacheRead: u.cache_read_input_tokens,
            cacheWrite: u.cache_creation_input_tokens,
          } : undefined;
          this.emit("message_end", usage);
        }
        break;
      }

      case "user": {
        if (!Array.isArray(event.message?.content)) break;
        for (const item of event.message.content) {
          if (item?.type === "tool_result") {
            this.emit("tool_result", {
              id: item.tool_use_id,
              content: typeof item.content === "string" ? item.content : JSON.stringify(item.content),
              isError: false,
            });
          }
        }
        break;
      }

      case "result": {
        if (!active.turnPending) break;
        const sessionId = event.session_id;
        const cleared = isSessionId(sessionId) && sessionId === active.clearedSessionId;
        if (isSessionId(sessionId) && !cleared) this.updateSessionId(sessionId);
        // Claude reports cumulative cost. A cleared session's old ledger is no longer relevant.
        let costUsd: number | undefined;
        const total = event.total_cost_usd;
        if (!cleared && typeof total === "number" && Number.isFinite(total) && total >= 0) {
          costUsd = total >= this.sessionCost ? total - this.sessionCost : total;
          this.sessionCost = total;
        }
        const models = event.modelUsage ?? {};
        const entries = Object.values(models).filter(entry => entry && typeof entry === "object");
        const current = models[active.resolvedModel ?? ""] ?? models[active.model ?? ""]
          ?? (entries.length === 1 ? entries[0] : undefined);
        const stats: AgentEndStats = {
          durationMs: event.duration_ms ?? 0,
          costUsd,
          usage: cleared ? undefined : this.updateUsage(active, entries),
          contextWindow: current?.contextWindow,
        };
        if (event.is_error === true || event.subtype !== "success") {
          this.failTurn(active, new ClaudeTurnError(stats));
        } else {
          active.turnPending = false;
          this.emit("agent_end", stats);
        }
        break;
      }
    }
  }
}
