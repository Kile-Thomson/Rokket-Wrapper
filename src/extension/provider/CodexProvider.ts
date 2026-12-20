import type { ChildProcess } from "child_process";
import spawn from "cross-spawn";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createCliEnvironment, resolveCliExecutable } from "../cli-executable";
import { IAgentProvider } from "./IAgentProvider";
import { resolveShellEnv } from "../shell-env";

// Each turn uses a fresh Codex process. The CLI restores history on resume.
interface CodexThreadStarted {
  type: "thread.started";
  thread_id: string;
}

interface CodexAgentMessageItem {
  id: string;
  type: "agent_message";
  text: string;
}

interface CodexCommandExecutionItem {
  id: string;
  type: "command_execution";
  command: string;
  aggregated_output: string;
  exit_code: number | null;
  status: "in_progress" | "completed" | "failed";
}

type CodexItem = CodexAgentMessageItem | CodexCommandExecutionItem | { id: string; type: string };

interface CodexItemStarted {
  type: "item.started";
  item: CodexItem;
}

interface CodexItemCompleted {
  type: "item.completed";
  item: CodexItem;
}

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

interface CodexTurnCompleted {
  type: "turn.completed";
  usage?: CodexUsage;
}

interface CodexTurnFailed {
  type: "turn.failed";
}

type CodexEvent =
  | CodexThreadStarted
  | CodexItemStarted
  | CodexItemCompleted
  | CodexTurnCompleted
  | CodexTurnFailed;

interface CodexTurn {
  child?: ChildProcess;
  finished: boolean;
  model: string | null;
  startedAt: number;
}

export class CodexProvider extends IAgentProvider {
  private workingDir: string = process.cwd();
  private threadId: string | null = null;
  private activeTurn: CodexTurn | null = null;
  private _model: string | null = null;
  private _effort: string | null = null;

  constructor(private readonly codexPath: string | (() => string) = "codex") {
    super();
  }

  override get model(): string | null { return this._model; }
  override set model(value: string | null) { this._model = value; }

  override get effort(): string | null { return this._effort; }
  override set effort(value: string | null) { this._effort = value; }

  async start(workingDir: string): Promise<void> {
    this.workingDir = workingDir;
    this.emit("log", "CodexProvider started");
  }

  async prompt(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    const previous = this.activeTurn;
    const turn: CodexTurn = { finished: false, model: this._model, startedAt: Date.now() };
    this.activeTurn = turn;
    if (previous && !previous.finished) previous.child?.kill("SIGTERM");

    let tempDir: string | undefined;
    const cleanup = () => {
      if (tempDir) fs.rm(tempDir, { recursive: true, force: true }, () => {});
    };
    let child: ChildProcess | undefined;
    try {
      const tempFiles: string[] = [];
      if (images?.length) {
        tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "codex-img-"));
        for (const [index, image] of images.entries()) {
          const ext = (image.mimeType.split("/")[1] ?? "png").replace(/[^a-z0-9]/gi, "");
          const file = path.join(tempDir, `${index}.${ext}`);
          await fs.promises.writeFile(file, Buffer.from(image.data, "base64"));
          tempFiles.push(file);
        }
      }

      const shellEnv = await resolveShellEnv();
      if (this.activeTurn !== turn) {
        cleanup();
        return;
      }
      const cwd = this.workingDir;
      const env = createCliEnvironment(cwd, shellEnv);
      turn.model = this._model;
      const command = typeof this.codexPath === "function" ? this.codexPath() : this.codexPath;
      const executable = resolveCliExecutable(command, env);
      if (executable) {
        child = spawn(executable, this.buildArgs(tempFiles), {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      }
    } catch {
      cleanup();
      if (this.activeTurn !== turn) return;
      this.activeTurn = null;
      throw new Error("Could not prepare the Codex turn");
    }

    if (!child) {
      cleanup();
      this.activeTurn = null;
      throw new Error("Codex CLI not found");
    }
    turn.child = child;

    let lineBuffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (this.activeTurn !== turn || turn.finished) return;
      const lines = (lineBuffer + chunk).split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) this.parseLine(turn, trimmed);
      }
    });

    // CLI diagnostics can contain prompts or credentials. Drain without logging.
    child.stderr!.resume();
    child.on("error", (err: NodeJS.ErrnoException) => {
      this.failTurn(turn, err.code === "ENOENT" ? "Codex CLI not found" : "Could not run the Codex CLI");
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      if (this.activeTurn !== turn) return;
      if (lineBuffer.trim()) this.parseLine(turn, lineBuffer.trim());
      if (!turn.finished) {
        this.failTurn(turn, code === 0 ? "Codex exited before completing the turn" :
          `Codex exited with code ${code}, signal ${signal}`);
      }
      if (this.activeTurn === turn) this.activeTurn = null;
    });

    // A broken pipe can precede the CLI's terminal event or exit status.
    child.stdin!.on("error", () => {});
    this.emit("agent_start");
    if (this.activeTurn === turn) child.stdin!.end(text, "utf8");
  }

  private cancelTurn(): void {
    const turn = this.activeTurn;
    this.activeTurn = null;
    turn?.child?.kill("SIGTERM");
  }

  async abort(): Promise<void> {
    this.cancelTurn();
  }

  async stop(): Promise<void> {
    await this.abort();
  }

  isRunning(): boolean {
    return this.activeTurn !== null;
  }

  override resetSession(): void {
    this.threadId = null;
    this.cancelTurn();
    this.emit("log", "[codex] session reset; next prompt will start a new thread");
  }

  private buildArgs(imagePaths: string[] = []): string[] {
    const args = [
      "exec",
      ...(this.threadId ? ["resume"] : []),
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
    ];
    if (this._model) args.push("--model", this._model);
    if (this._effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(this._effort)}`);
    for (const file of imagePaths) args.push("-i", file);

    // End the image options before passing the session ID or stdin marker.
    args.push("--", ...(this.threadId ? [this.threadId] : []), "-");
    return args;
  }

  private failTurn(turn: CodexTurn, message: string): void {
    if (this.activeTurn !== turn || turn.finished) return;
    turn.finished = true;
    this.emit("error", new Error(message));
  }

  private parseLine(turn: CodexTurn, line: string): void {
    if (this.activeTurn !== turn || turn.finished) return;
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      return;
    }

    switch (event?.type) {
      case "thread.started":
        if (typeof event.thread_id !== "string" || !event.thread_id) break;
        this.threadId = event.thread_id;
        this.emit("system_init", { sessionId: event.thread_id, model: turn.model ?? "codex" });
        break;

      case "item.started":
        if (event.item?.type === "command_execution") {
          const item = event.item as CodexCommandExecutionItem;
          this.emit("tool_call", {
            name: "shell",
            input: { command: item.command },
            id: item.id,
          });
        }
        break;

      case "item.completed": {
        const item = event.item;
        if (item?.type === "agent_message") {
          const msg = item as CodexAgentMessageItem;
          if (msg.text) {
            this.emit("message_chunk", msg.text);
            if (this.activeTurn === turn) this.emit("message_end");
          }
        } else if (item?.type === "command_execution") {
          const cmd = item as CodexCommandExecutionItem;
          this.emit("tool_result", {
            id: cmd.id,
            content: cmd.aggregated_output,
            isError: cmd.exit_code !== 0 && cmd.exit_code !== null,
          });
        }
        break;
      }

      case "turn.completed": {
        turn.finished = true;
        const u = event.usage;
        this.emit("agent_end", {
          durationMs: Date.now() - turn.startedAt,
          usage: u ? {
            input: u.input_tokens,
            output: u.output_tokens,
            cacheRead: u.cached_input_tokens,
            reasoningOutput: u.reasoning_output_tokens,
          } : undefined,
        });
        break;
      }

      case "turn.failed":
        this.failTurn(turn, "Codex turn failed");
        break;

      default:
        // Non-terminal events such as retry errors do not end the turn.
        break;
    }
  }
}
