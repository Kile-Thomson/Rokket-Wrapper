import type { TelegramApi, TelegramUpdate, CallbackQuery } from "./api";
import { redactToken } from "./api";
import { TranscriptionError } from "../openai/transcribe";
import { truncateMessage, markdownToTelegramHtml, escapeHtml } from "./formatter";
import type { TopicManager, TopicManagerLogger } from "./topicManager";
import { PollerCoordinator } from "./poller-coordinator";
import * as fs from "fs";
import * as path from "path";

export interface SessionResolver {
  (sessionId: string): BridgeSessionState | undefined;
}

export interface BridgeSessionState {
  client: BridgeClient | null;
  isStreaming: boolean;
  /** Identifies the conversation a queued message may reach, not just the panel. */
  conversation?: symbol;
  /** Resolves only after summary preparation and the summary reply both finish. */
  restoreReady?: Promise<boolean>;
}

export interface BridgeImage {
  type: "image";
  data: string;
  mimeType: string;
}

export interface BridgeClient {
  abort(): Promise<void>;
  prompt(message: string, images?: BridgeImage[]): Promise<unknown>;
}

interface StreamingState {
  threadId: number | null;
  chatId: number | string;
  conversation?: symbol;
  turn?: TelegramTurn;
  messageId: number | null;
  accumulatedText: string;
  pendingEdit: ReturnType<typeof setTimeout> | null;
  editing: Promise<void> | null;
  placeholderPromise: Promise<number | null> | null;
  finishing: boolean;
}

interface QueuedMessage {
  text: string;
  images?: BridgeImage[];
  routeLabel: string;
  /** Thread the message arrived on. number = topic thread, null = General topic. */
  originThreadId?: number | null;
  isGeneralTopic?: boolean;
}

interface QueuedDelivery extends QueuedMessage {
  conversation?: symbol;
  restoreOutcome?: Promise<boolean | "timeout">;
}

type TurnEnd = "finished" | "cancelled";

interface TelegramTurn {
  threadId: number | null;
  chatId: number | string;
  conversation?: symbol;
  ended: Promise<TurnEnd>;
  end: (outcome: TurnEnd) => void;
}

export type InboundMessageCallback = (sessionId: string, text: string, images?: BridgeImage[], opts?: { isGeneralTopic?: boolean }) => void;
export type RestartRequestCallback = (sessionId: string) => Promise<boolean>;
export type LaunchRequestCallback = (folderPath: string) => Promise<void>;

interface PendingQuestion {
  resolve: (value: string | null) => void;
  optionMap: Map<string, string>;
  messageId: number;
  // null = General topic (omit message_thread_id on follow-up edits).
  threadId: number | null;
}

interface ActiveTool {
  messageId: number;
  // null = General topic (omit message_thread_id on follow-up edits).
  threadId: number | null;
  toolName: string;
  summary: string;
  startMs: number;
}

export class TelegramBridge {
  private chatId: number | string;
  private readonly streamingState = new Map<string, StreamingState>();
  private streamingGeneration = 0;
  private readonly EDIT_THROTTLE_MS = 2000;
  private streamingGranularity: "off" | "throttled" | "final-only" = "throttled";
  private onInboundMessage: InboundMessageCallback | undefined;
  private onRestartRequest: RestartRequestCallback | undefined;
  private readonly messageQueue = new Map<string, QueuedDelivery[]>();
  private readonly processingSession = new Set<string>();
  /** The session that owns the General topic (no thread id). null = none. */
  private generalSessionId: string | null = null;
  /** Telegram user id allowed to drive the bot. null = no owner gate. */
  private ownerId: number | null = null;
  /** Fired when a General-topic message resolves to a project to open. */
  private onLaunchRequest: LaunchRequestCallback | undefined;
  /** Base directories scanned by findProjects. Empty = launcher disabled. */
  private projectSearchDirs: string[] = [];
  /** Ranked dirs from the last multi-match search, awaiting a numbered reply. */
  private pendingLaunchChoices: string[] = [];
  // Keep the response route until the turn ends.
  private readonly activeTurns = new Map<string, TelegramTurn>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly activeTools = new Map<string, ActiveTool>();
  private readonly pendingToolEnds = new Map<string, { isError: boolean; durationMs?: number }>();
  private readonly activeToolsBySession = new Map<string, Set<string>>();
  private readonly toolTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ORPHANED_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
  private coordinator: PollerCoordinator | null = null;
  private polling = false;
  private disposed = false;
  private transcribeVoice: ((audioBuffer: Buffer) => Promise<string>) | undefined;
  private readonly typingLoops = new Map<string, ReturnType<typeof setInterval>>();
  private readonly turnStartMs = new Map<string, number>();
  private readonly TYPING_INTERVAL_MS = 4500;
  private readonly _activeDeliveries = new Set<Promise<void>>();
  private readonly cancelDeliveryWaits = new Set<() => void>();

  async waitForAllDeliveries(): Promise<void> {
    while (this._activeDeliveries.size > 0) {
      await Promise.allSettled(Array.from(this._activeDeliveries));
    }
  }

  constructor(
    private readonly api: TelegramApi,
    private readonly topicManager: TopicManager,
    private readonly resolveSession: SessionResolver,
    private readonly logger: TopicManagerLogger,
    private readonly botToken: string,
    chatId: number | string,
    transcribeVoice?: (audioBuffer: Buffer) => Promise<string>,
  ) {
    this.chatId = chatId;
    this.transcribeVoice = transcribeVoice;
  }

  setStreamingGranularity(value: "off" | "throttled" | "final-only"): void {
    this.streamingGranularity = value;
  }

  /**
   * Retargets the bridge at a new chat id after a supergroup migration so
   * subsequent sends land in the upgraded chat.
   */
  setChatId(chatId: number | string): void {
    this.chatId = chatId;
  }

  setOnInboundMessage(cb: InboundMessageCallback): void {
    this.onInboundMessage = cb;
  }

  setOnRestartRequest(cb: RestartRequestCallback): void {
    this.onRestartRequest = cb;
  }

  getGeneralSessionId(): string | null {
    return this.generalSessionId;
  }

  setGeneralSession(sessionId: string | null): void {
    this.generalSessionId = sessionId;
    this.logger.info(`[telegram-bridge] General session set to ${sessionId}`);
  }

  setOwnerId(id: number | null): void {
    this.ownerId = id;
  }

  setOnLaunchRequest(cb: LaunchRequestCallback): void {
    this.onLaunchRequest = cb;
  }

  setProjectSearchDirs(dirs: string[]): void {
    this.projectSearchDirs = dirs;
  }

  /**
   * Fuzzy-matches a free-text query against directory names under the
   * configured search dirs. Strips conversational stop-words, normalizes
   * separators, and scores exact (3) over substring (2) matches. Returns the
   * matching absolute paths sorted best-first, or [] when nothing scores.
   */
  async findProjects(query: string): Promise<string[]> {
    const stopWords = new Set([
      "hey", "hi", "hello", "please", "can", "you", "the", "a", "an",
      "my", "in", "it", "its", "is", "at", "to", "for", "of", "on",
      "and", "or", "with", "this", "that", "from", "i", "me",
      "folder", "folders", "directory", "dir", "project", "projects",
      "launch", "open", "start", "go", "find", "switch", "load",
      "gsd", "vscode", "code", "session", "workspace", "up",
    ]);
    const words = query
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 1 && !stopWords.has(w));

    if (words.length === 0 || this.projectSearchDirs.length === 0) return [];

    const matches: { dir: string; score: number }[] = [];

    for (const baseDir of this.projectSearchDirs) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".")) continue;
        const folderLower = entry.name.toLowerCase().replace(/[-_\s]/g, "");
        const score = words.reduce((s, w) => {
          const wNorm = w.replace(/[-_\s]/g, "");
          if (folderLower === wNorm) return s + 3;
          if (folderLower.includes(wNorm) && wNorm.length >= 3) return s + 2;
          return s;
        }, 0);
        if (score >= 2) {
          matches.push({ dir: path.join(baseDir, entry.name), score });
        }
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.map((m) => m.dir);
  }

  /**
   * Resolves where a session's outbound messages should go.
   * `undefined` = thread unknown (caller should bail), `null` = General topic
   * (send with no `message_thread_id`), `number` = a specific topic thread.
   */
  private getResponseThread(sessionId: string, allowGeneralFallback = false): number | null | undefined {
    if (this.disposed) return undefined;
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      if (turn.chatId !== this.chatId || turn.conversation !== this.resolveSession(sessionId)?.conversation ||
          !this.ownsReplyTopic(sessionId, turn.threadId, turn)) return undefined;
      return turn.threadId;
    }
    const topic = this.topicManager.getTopicForSession(sessionId);
    if (topic != null) return topic;
    if (allowGeneralFallback && sessionId === this.generalSessionId) return null;
    return undefined;
  }

  private ownsReplyTopic(sessionId: string, threadId: number | null, turn: TelegramTurn | undefined): boolean {
    if (turn) return threadId === null || this.topicManager.getSessionForTopic(threadId) === sessionId;
    return threadId === this.topicManager.getTopicForSession(sessionId);
  }

  /** Sends a message, adding `message_thread_id` only when the thread is a real topic (non-null). */
  private sendToThread(threadId: number | null | undefined, text: string, opts: Record<string, unknown> = {}): Promise<{ message_id: number }> {
    const sendOpts: Record<string, unknown> = { ...opts };
    if (threadId != null) sendOpts.message_thread_id = threadId;
    return this.api.sendMessage(this.chatId, text, sendOpts);
  }

  startPolling(): void {
    if (this.polling || this.disposed) return;
    this.polling = true;

    const coord = new PollerCoordinator(this.api, this.botToken, this.logger);
    coord.setOnUpdates((updates) => {
      this.handleUpdates(updates as TelegramUpdate[]).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.info(`[telegram-bridge] handleUpdates error: ${redactToken(msg, this.botToken)}`);
      });
    });
    this.coordinator = coord;
    coord.start().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] Coordinator start error: ${redactToken(msg, this.botToken)}`);
    });
  }

  stopPolling(): void {
    this.polling = false;
    this.coordinator?.stop();
    this.coordinator = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
    this.clearStreamingState();
    for (const cancel of this.cancelDeliveryWaits) cancel();
    this.cancelDeliveryWaits.clear();
    this.processingSession.clear();
    for (const pending of this.pendingQuestions.values()) pending.resolve(null);
    this.pendingQuestions.clear();
    for (const timer of this.toolTimeouts.values()) clearTimeout(timer);
    this.toolTimeouts.clear();
    this.activeTools.clear();
    this.pendingToolEnds.clear();
    this.activeToolsBySession.clear();
  }

  /** For testing only — directly process updates without going through the IPC poller. */
  async _testInjectUpdates(updates: TelegramUpdate[]): Promise<void> {
    await this.handleUpdates(updates);
    await this.waitForAllDeliveries();
  }

  private async handleUpdates(updates: TelegramUpdate[]): Promise<void> {
    for (const update of updates) {
      if (this.disposed) return;
      if (update.callback_query) {
        // Owner gate (opt-in) also covers inline-button taps: once an owner is
        // set, only they may trigger restart/question callbacks. /whoami has no
        // callback, so gating here doesn't block id discovery.
        if (this.ownerId && update.callback_query.from?.id !== this.ownerId) {
          this.logger.info(
            `[telegram-bridge] Callback denied — sender ${update.callback_query.from?.id} is not owner ${this.ownerId}`,
          );
          // Ack so the client clears the button spinner instead of hanging.
          await this.api.answerCallbackQuery(update.callback_query.id, "Not authorized").catch(() => {});
          continue;
        }
        await this.handleCallbackQuery(update.callback_query);
        continue;
      }
      const message = update.message;
      if (!message) {
        this.logger.info("[telegram-bridge] Skipping update without message");
        continue;
      }
      const hasText = !!message.text;
      const hasPhoto = !!message.photo?.length;
      const hasVoice = !!message.voice;
      if (!hasText && !hasPhoto && !hasVoice) {
        this.logger.info("[telegram-bridge] Skipping message without text, photo, or voice");
        continue;
      }
      if (message.from?.is_bot) {
        this.logger.info("[telegram-bridge] Skipping bot message");
        continue;
      }

      // Strip @botname suffix that Telegram appends to slash commands in groups
      // e.g. "/gsd@MyBot" → "/gsd", "/restart@MyBot arg" → "/restart arg"
      const normalizeCommand = (t: string) =>
        t.replace(/^(\/\w+)@\w+/, "$1");
      const rawText = normalizeCommand(
        hasPhoto
          ? (message.caption ?? message.text ?? "")
          : (message.text ?? ""),
      );
      if (rawText.toLowerCase().startsWith("/telegram")) {
        this.logger.info("[telegram-bridge] Skipping /telegram command");
        continue;
      }

      // /whoami is handled before the owner gate so anyone can discover their id.
      if (rawText.toLowerCase() === "/whoami") {
        const userId = message.from?.id;
        const username = message.from?.username ? ` (@${message.from.username})` : "";
        await this.sendToThread(
          message.message_thread_id ?? null,
          `Your Telegram user ID: \`${String(userId)}\`${username}`,
          { parse_mode: "Markdown" },
        ).catch(() => {});
        continue;
      }

      // Owner gate (opt-in): only enforced once an owner is configured. With no
      // owner set the bot stays open as before; setting an owner locks it to
      // that sender. Runs after /whoami and /telegram so those stay reachable.
      // Wrong sender → log and drop silently (mirrors gsd-vscode, no reply).
      if (this.ownerId && message.from?.id !== this.ownerId) {
        this.logger.info(
          `[telegram-bridge] Message denied — sender ${message.from?.id} is not owner ${this.ownerId}`,
        );
        continue;
      }

      const isGeneralTopic = message.message_thread_id == null;

      // General topic (no thread id) is the command channel: numbered replies to
      // a prior launch shortlist, explicit /launch paths, and natural-language
      // project searches are all resolved here before falling back to the
      // General-topic leader session.
      if (isGeneralTopic) {
        // Reply to a prior multi-match launch shortlist (e.g. "2").
        if (await this.tryNumberedSelection(rawText) || this.disposed) continue;

        // Explicit /launch <path> — treated as a literal path.
        const launchPath = this.parseLaunchCommand(rawText);
        if (rawText.trim().startsWith("/") && launchPath) {
          await this.handleLaunchCommand(launchPath);
          continue;
        }

        // Natural-language project search ("open RokketDocs").
        if (await this.tryProjectSearch(rawText) || this.disposed) continue;

        // Otherwise route to the General-topic leader session if one exists.
        if (this.generalSessionId && rawText) {
          this.enqueueMessage(this.generalSessionId, {
            text: rawText,
            routeLabel: "text",
            originThreadId: null,
            isGeneralTopic: true,
          });
          continue;
        }
        if (!rawText) {
          this.logger.info("[telegram-bridge] General topic: ignoring non-text message");
          continue;
        }
        this.logger.info("[telegram-bridge] General topic: no general session");
        const hint = this.projectSearchDirs.length > 0
          ? "💬 No active session. Try telling me which project to launch — e.g. \"open RokketDocs\"."
          : "💬 No session is linked to General yet. Turn on Telegram sync for a session from the RokketWrapper sidebar, then chat here.";
        await this.sendToThread(null, hint, { parse_mode: "HTML" }).catch(() => {});
        continue;
      }

      const originThreadId = message.message_thread_id!;
      const sessionId = this.topicManager.getSessionForTopic(originThreadId);
      if (!sessionId) {
        this.logger.info(
          `[telegram-bridge] No session for topic ${originThreadId}`,
        );
        continue;
      }

      if (rawText.toLowerCase() === "/restart") {
        await this.handleRestartCommand(sessionId, originThreadId);
        continue;
      }

      const conversation = this.resolveSession(sessionId)?.conversation;
      const stillOwnsOrigin = () => !this.disposed && this.topicManager.getSessionForTopic(originThreadId) === sessionId &&
        this.resolveSession(sessionId)?.conversation === conversation;
      // Handle voice transcription
      if (hasVoice) {
        await this.handleVoiceMessage(sessionId, message.voice!.file_id, originThreadId, stillOwnsOrigin);
        continue;
      }

      const isSlashCommand =
        rawText.startsWith("/") && !rawText.toLowerCase().startsWith("/telegram");

      let images: BridgeImage[] | undefined;
      if (hasPhoto) {
        const photo = message.photo![message.photo!.length - 1];
        this.logger.info(
          `[telegram-bridge] Photo detected, file_id=${photo.file_id}`,
        );
        try {
          const file = await this.api.getFile(photo.file_id);
          if (this.disposed) return;
          if (!file.file_path) {
            throw new Error("getFile returned no file_path");
          }
          this.logger.info(
            `[telegram-bridge] Download started for ${photo.file_id}`,
          );
          const downloaded = await this.api.downloadFile(file.file_path);
          if (this.disposed) return;
          images = [
            {
              type: "image",
              data: downloaded.base64,
              mimeType: downloaded.mimeType,
            },
          ];
          this.logger.info(
            `[telegram-bridge] Image injected for ${photo.file_id}`,
          );
        } catch (err: unknown) {
          if (this.disposed) return;
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.info(
            `[telegram-bridge] Failed to download photo: ${redactToken(errMsg, this.botToken)}`,
          );
          if (!rawText) {
            this.logger.info(
              "[telegram-bridge] No caption/text after download failure, skipping message",
            );
            continue;
          }
        }
      }

      const text = rawText;
      const routeLabel = isSlashCommand ? "command" : hasPhoto ? "photo" : "text";
      if (!stillOwnsOrigin()) continue;
      this.enqueueMessage(sessionId, { text, images, routeLabel, originThreadId, isGeneralTopic: false });
    }
  }

  /**
   * Extracts a folder path from an explicit `/launch <path>` or natural
   * `launch <path>` / `open <path>` command. Returns the literal path, or null
   * when the text isn't a launch command.
   */
  parseLaunchCommand(text: string): string | null {
    const trimmed = text.trim();
    // /launch <path>
    const slashMatch = trimmed.match(/^\/launch\s+(.+)$/i);
    if (slashMatch) return slashMatch[1].trim();
    // "launch gsd in <path>" / "launch <path>" / "open <path>"
    const naturalMatch = trimmed.match(/^(?:launch\s+(?:gsd\s+in\s+)?|open\s+(?:project\s+)?)(.+)$/i);
    if (naturalMatch) return naturalMatch[1].trim();
    return null;
  }

  /**
   * Fuzzy-searches the configured dirs for the query. One match launches
   * immediately; several post a numbered shortlist stashed for the next reply.
   * Returns true when the message was handled as a project search.
   */
  private async tryProjectSearch(text: string): Promise<boolean> {
    if (this.projectSearchDirs.length === 0) return false;
    const matches = await this.findProjects(text);
    if (this.disposed || matches.length === 0) return false;
    if (matches.length === 1) {
      await this.handleLaunchCommand(matches[0]);
      return true;
    }
    const top = matches.slice(0, 5);
    this.pendingLaunchChoices = top;
    const lines = top.map((p, i) => `${i + 1}. ${escapeHtml(path.basename(p))}`);
    lines.unshift("Found multiple matches — reply with a number:");
    await this.sendToThread(null, lines.join("\n"), { parse_mode: "HTML" }).catch(() => {});
    return true;
  }

  /**
   * Resolves a bare numeric reply against a prior multi-match shortlist and
   * launches the chosen project. Returns false when there is no pending
   * shortlist or the reply isn't a valid choice.
   */
  private async tryNumberedSelection(text: string): Promise<boolean> {
    if (this.pendingLaunchChoices.length === 0) return false;
    const num = parseInt(text.trim(), 10);
    if (isNaN(num) || num < 1 || num > this.pendingLaunchChoices.length) return false;
    const chosen = this.pendingLaunchChoices[num - 1];
    this.pendingLaunchChoices = [];
    await this.handleLaunchCommand(chosen);
    return true;
  }

  /** Fires the launch callback for a resolved folder, reporting 🚀/✅/❌ to General. */
  private async handleLaunchCommand(folderPath: string): Promise<void> {
    this.logger.info(`[telegram-bridge] Launch command: "${folderPath}"`);
    if (!this.onLaunchRequest) {
      await this.sendToThread(null, "⚠️ Launch is not available — no handler configured.").catch(() => {});
      return;
    }
    await this.sendToThread(null, `🚀 Launching in <code>${escapeHtml(folderPath)}</code>…`, { parse_mode: "HTML" }).catch(() => {});
    if (this.disposed) return;
    try {
      await this.onLaunchRequest(folderPath);
      if (this.disposed) return;
      await this.sendToThread(null, `✅ Opened <code>${escapeHtml(folderPath)}</code> — a new topic will appear when sync starts.`, { parse_mode: "HTML" }).catch(() => {});
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.disposed) return;
      this.logger.info(`[telegram-bridge] Launch failed: ${errMsg}`);
      await this.sendToThread(null, `❌ Launch failed: ${escapeHtml(errMsg)}`, { parse_mode: "HTML" }).catch(() => {});
    }
  }

  private async handleVoiceMessage(sessionId: string, fileId: string, threadId: number, stillOwnsOrigin: () => boolean): Promise<void> {
    this.logger.info(`[telegram-bridge] Voice message received for ${sessionId}, file_id=${fileId}`);

    if (!this.transcribeVoice) {
      this.logger.info("[telegram-bridge] No transcription provider configured — cannot transcribe voice");
      await this.api.sendMessage(this.chatId, "⚠️ Voice transcription is not configured. Set an API key for your chosen provider in the voice settings.", {
        message_thread_id: threadId,
        parse_mode: "HTML",
      }).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      return;
    }

    let statusMsgId: number | null = null;
    try {
      const statusMsg = await this.api.sendMessage(this.chatId, "🎙️ Transcribing…", {
        message_thread_id: threadId,
      });
      statusMsgId = statusMsg.message_id;
    } catch {
      // non-fatal — continue without status message
    }

    if (!stillOwnsOrigin()) return;
    try {
      const file = await this.api.getFile(fileId);
      if (!stillOwnsOrigin()) return;
      if (!file.file_path) throw new Error("getFile returned no file_path");

      const audioBuffer = await this.api.downloadFileBuffer(file.file_path);
      if (!stillOwnsOrigin()) return;
      const transcript = await this.transcribeVoice(audioBuffer);
      if (!stillOwnsOrigin()) return;

      this.logger.info(`[telegram-bridge] Transcribed voice for ${sessionId}: ${transcript.slice(0, 80)}`);

      if (statusMsgId !== null) {
        await this.api.editMessageText(this.chatId, statusMsgId, `🎙️ ${transcript}`, {
          message_thread_id: threadId,
        }).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      }

      if (stillOwnsOrigin()) this.enqueueMessage(sessionId, { text: transcript, routeLabel: "voice", originThreadId: threadId });
    } catch (err: unknown) {
      if (!stillOwnsOrigin()) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] Voice transcription failed: ${errMsg}`);
      const userMsg = err instanceof TranscriptionError
        ? `❌ Transcription failed: ${errMsg}`
        : "❌ Voice transcription failed — check the output channel for details.";
      if (statusMsgId !== null) {
        await this.api.editMessageText(this.chatId, statusMsgId, userMsg, { message_thread_id: threadId }).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      } else {
        await this.api.sendMessage(this.chatId, userMsg, { message_thread_id: threadId }).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      }
    }
  }

  private enqueueMessage(sessionId: string, msg: QueuedMessage): void {
    if (this.disposed) return;
    let queue = this.messageQueue.get(sessionId);
    if (!queue) {
      queue = [];
      this.messageQueue.set(sessionId, queue);
    }
    const session = this.resolveSession(sessionId);
    // Start the deadline at enqueue so a slow earlier delivery cannot hide a timely restore.
    const restoreOutcome = session?.restoreReady && this.withTimeout(session.restoreReady, this.RESTORE_TIMEOUT_MS).catch(() => false);
    queue.push({ ...msg, conversation: session?.conversation, restoreOutcome });

    const isProcessing = this.processingSession.has(sessionId);
    this.logger.info(`[telegram-bridge] Enqueued ${msg.routeLabel} for ${sessionId} (queueLen=${queue.length}, processing=${isProcessing})`);
    if (!isProcessing) {
      this.drainQueue(sessionId);
    }
  }

  private readonly CLIENT_MAX_RETRIES = 5;
  private readonly PROMPT_TIMEOUT_MS = 120_000;
  private readonly RESTORE_TIMEOUT_MS = 120_000;
  private readonly TURN_WAIT_MS = 120_000;

  private releaseTurn(sessionId: string, turn: TelegramTurn, outcome: TurnEnd): void {
    if (this.activeTurns.get(sessionId) !== turn) return;
    this.activeTurns.delete(sessionId);
    turn.end(outcome);
  }

  private async withTimeout<T>(operation: Promise<T> | undefined, delay: number): Promise<T | "timeout"> {
    if (this.disposed) return "timeout";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const timeout = new Promise<"timeout">(resolve => {
      cancel = () => { clearTimeout(timer); resolve("timeout"); };
      timer = setTimeout(cancel, delay);
    });
    this.cancelDeliveryWaits.add(cancel);
    try {
      return await (operation ? Promise.race([operation, timeout]) : timeout);
    } finally {
      clearTimeout(timer);
      this.cancelDeliveryWaits.delete(cancel);
    }
  }

  private drainQueue(sessionId: string): void {
    const queue = this.messageQueue.get(sessionId);
    if (!queue || queue.length === 0) {
      this.processingSession.delete(sessionId);
      this.messageQueue.delete(sessionId);
      this.logger.info(`[telegram-bridge] Drain complete for ${sessionId}`);
      return;
    }

    this.processingSession.add(sessionId);
    const msg = queue.shift()!;
    this.logger.info(`[telegram-bridge] Draining ${msg.routeLabel} for ${sessionId} (remaining=${queue.length})`);

    const waitForClient = async (): Promise<void> => {
      for (let attempt = 0; !this.disposed && attempt < this.CLIENT_MAX_RETRIES; attempt++) {
        const s = this.resolveSession(sessionId);
        if (s?.conversation !== msg.conversation || s?.client) return;
        this.logger.info(`[telegram-bridge] Waiting for client ${sessionId} (attempt ${attempt + 1}/${this.CLIENT_MAX_RETRIES})`);
        const delay = Math.min(2000 * Math.pow(2, attempt), 16000) + Math.floor(Math.random() * 500);
        await this.withTimeout(undefined, delay);
      }
    };

    const responseThread = msg.originThreadId !== undefined
      ? msg.originThreadId : this.topicManager.getTopicForSession(sessionId);
    const ownsOrigin = (): boolean => !this.disposed && this.messageQueue.get(sessionId) === queue &&
      (msg.isGeneralTopic ? this.generalSessionId === sessionId
        : msg.originThreadId == null || this.topicManager.getSessionForTopic(msg.originThreadId) === sessionId);
    const notifyUnavailable = (reason: string, canRestart = true) => {
      if (this.disposed) return;
      this.logger.info(`[telegram-bridge] unavailable for ${sessionId}: ${reason}`);
      if (responseThread === undefined || !ownsOrigin()) return;
      const sendOpts: Record<string, unknown> = canRestart ? {
        reply_markup: {
          inline_keyboard: [[{ text: "🔄 Restart GSD", callback_data: `restart:${sessionId}` }]],
        },
      } : {};
      if (responseThread != null) sendOpts.message_thread_id = responseThread;
      this.api.sendMessage(
        this.chatId,
        `⚠️ GSD is not responding — ${reason}. Your message was received but could not be delivered.`,
        sendOpts,
      ).catch((err: unknown) => this.logger.info(`[telegram-bridge] failed to send unavailable notice: ${err instanceof Error ? err.message : String(err)}`));
    };

    const deliver = async () => {
      if (msg.restoreOutcome) {
        const restored = await msg.restoreOutcome;
        if (this.disposed) return;
        if (restored !== true) {
          const reason = restored === "timeout" ? "the conversation is still being restored; retry when it finishes"
            : "the conversation restore did not finish; reopen it or start a new conversation in VS Code";
          notifyUnavailable(reason, false);
          return;
        }
      }

      const previousTurn = this.activeTurns.get(sessionId);
      if (previousTurn && this.resolveSession(sessionId)?.conversation === msg.conversation) {
        if (previousTurn.conversation !== msg.conversation) {
          this.clearStreamingState(sessionId);
        } else if (await this.withTimeout(previousTurn.ended, this.TURN_WAIT_MS) === "timeout") {
          notifyUnavailable("the previous reply is still running; please retry when it finishes", false);
          return;
        }
      }

      await waitForClient();
      if (!ownsOrigin()) return;
      let current = this.resolveSession(sessionId);
      if (current?.conversation !== msg.conversation) {
        notifyUnavailable("the conversation changed", false);
        return;
      }
      if (!current?.client) {
        notifyUnavailable("the session is not running");
        return;
      }

      if (current.isStreaming) {
        this.logger.info(`[telegram-bridge] Session ${sessionId} is streaming — aborting first`);
        try {
          await current.client.abort();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("abort") && !msg.includes("cancel") && !msg.includes("stream")) {
            console.debug("[telegram] unexpected error in streaming path:", err);
          }
        }
        if (this.disposed) return;
        await this.withTimeout(undefined, 800);
        await waitForClient();
        if (!ownsOrigin()) return;
        current = this.resolveSession(sessionId);
        if (current?.conversation !== msg.conversation) {
          notifyUnavailable("the conversation changed", false);
          return;
        }
        if (!current?.client) {
          notifyUnavailable("the session stopped while handling a previous message");
          return;
        }
      }

      if (responseThread === undefined) return;
      this.onInboundMessage?.(sessionId, msg.text, msg.images, { isGeneralTopic: msg.isGeneralTopic });
      if (!ownsOrigin()) return;
      let end!: TelegramTurn["end"];
      const ended = new Promise<TurnEnd>(resolve => { end = resolve; });
      const turn: TelegramTurn = { threadId: responseThread, chatId: this.chatId, conversation: msg.conversation, ended, end };
      this.activeTurns.set(sessionId, turn);
      this.startTypingLoop(sessionId, responseThread);
      this.logger.info(`[telegram-bridge] Calling prompt for ${sessionId}`);
      const settlePreparation = (failed: boolean): void => {
        if (this.activeTurns.get(sessionId) !== turn) return;
        const session = this.resolveSession(sessionId);
        if (session?.conversation !== turn.conversation) {
          this.clearStreamingState(sessionId);
        } else if (failed) {
          this.handleTurnFailure(sessionId);
        } else if (!session?.isStreaming) {
          this.stopTypingLoop(sessionId);
          this.releaseTurn(sessionId, turn, "finished");
        }
      };
      const client = current.client;
      const prepare = async () => {
        try {
          await client.prompt(msg.text, msg.images);
          settlePreparation(false);
        } catch (err: unknown) {
          if (this.disposed) return;
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.info(`[telegram-bridge] prompt error for ${sessionId}: ${redactToken(errMsg, this.botToken)}`);
          settlePreparation(true);
        }
      };
      const preparation = prepare();
      const waitForPreparation = Promise.race([
        preparation,
        // A terminal event can land before the host releases its preparation lock.
        // Stop cancels that lock, so do not wait for its stale promise.
        turn.ended.then(outcome => outcome === "cancelled" ? undefined : preparation),
      ]);
      const result = await this.withTimeout(waitForPreparation, this.PROMPT_TIMEOUT_MS);
      if (result === "timeout" && this.activeTurns.get(sessionId) === turn) {
        this.stopTypingLoop(sessionId);
        this.logger.info(`[telegram-bridge] prompt preparation timed out for ${sessionId}`);
        notifyUnavailable("the process stopped responding");
      }
    };

    const deliveryPromise = deliver()
      .catch((err: unknown) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.info(`[telegram-bridge] delivery error for ${sessionId}: ${redactToken(errMsg, this.botToken)}`);
        notifyUnavailable("an unexpected error occurred");
      })
      .finally(() => {
        this._activeDeliveries.delete(deliveryPromise);
        if (!this.disposed) this.drainQueue(sessionId);
      });
    this._activeDeliveries.add(deliveryPromise);
  }

  async sendQuestion(
    sessionId: string,
    requestId: string,
    title: string,
    options: string[],
  ): Promise<string | null> {
    const threadId = this.getResponseThread(sessionId);
    if (threadId === undefined) {
      this.logger.info(`[telegram-bridge] sendQuestion: no topic for session ${sessionId}`);
      return null;
    }

    const callbackPrefix = `q:${requestId}:`;
    const inlineKeyboard = options.map((opt, i) => [{
      text: opt,
      callback_data: `${callbackPrefix}${i}`,
    }]);

    try {
      const sendOpts: Record<string, unknown> = {
        reply_markup: { inline_keyboard: inlineKeyboard },
      };
      if (threadId != null) sendOpts.message_thread_id = threadId;
      const msg = await this.api.sendMessage(this.chatId, `❓ ${title}`, sendOpts);
      if (this.disposed) return null;

      const optionMap = new Map<string, string>();
      options.forEach((opt, i) => optionMap.set(`${callbackPrefix}${i}`, opt));

      return new Promise<string | null>((resolve) => {
        this.pendingQuestions.set(requestId, {
          resolve,
          optionMap,
          messageId: msg.message_id,
          threadId,
        });
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] sendQuestion error: ${redactToken(errMsg, this.botToken)}`);
      return null;
    }
  }

  cancelQuestion(requestId: string): void {
    const pending = this.pendingQuestions.get(requestId);
    if (pending) {
      this.pendingQuestions.delete(requestId);
      pending.resolve(null);
      const editOpts: Record<string, unknown> = { reply_markup: { inline_keyboard: [] } };
      if (pending.threadId != null) editOpts.message_thread_id = pending.threadId;
      this.api.editMessageText(this.chatId, pending.messageId, "⏭ Answered locally", editOpts)
        .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
    }
  }

  private async handleRestartCommand(sessionId: string, threadId: number | null): Promise<void> {
    if (this.disposed) return;
    this.logger.info(`[telegram-bridge] /restart command for ${sessionId}`);
    // null = General topic: omit message_thread_id so the edit/send targets the chat root.
    const editOpts: Record<string, unknown> = {};
    if (threadId != null) editOpts.message_thread_id = threadId;
    if (!this.onRestartRequest) {
      await this.sendToThread(threadId, "⚠️ Restart is not available.")
        .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      return;
    }
    const statusMsg = await this.sendToThread(threadId, "🔄 Restarting GSD…")
      .catch(() => null);
    if (this.disposed) return;
    const ok = await this.onRestartRequest(sessionId).catch(() => false);
    if (this.disposed) return;
    const resultText = ok ? "✅ GSD restarted." : "❌ Restart failed — no active session to restart.";
    if (statusMsg) {
      await this.api.editMessageText(this.chatId, statusMsg.message_id, resultText, editOpts)
        .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
    } else {
      await this.sendToThread(threadId, resultText)
        .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
    }
  }

  private async handleCallbackQuery(query: CallbackQuery): Promise<void> {
    const data = query.data;
    if (!data) return;

    // Note: the owner gate for callbacks lives in handleUpdates (the single
    // dispatch choke point), so non-owner taps never reach this handler.

    if (data.startsWith("restart:")) {
      const sessionId = data.slice("restart:".length);
      await this.api.answerCallbackQuery(query.id, "Restarting…").catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      // Route restart buttons back to their original topic.
      if (this.disposed) return;
      const threadId = query.message ? query.message.message_thread_id ?? null : this.getResponseThread(sessionId, true);
      if (query.message && (String(query.message.chat.id) !== String(this.chatId) ||
          (threadId === null ? this.generalSessionId !== sessionId
            : threadId === undefined || this.topicManager.getSessionForTopic(threadId) !== sessionId))) return;
      if (threadId !== undefined) {
        await this.handleRestartCommand(sessionId, threadId);
      }
      return;
    }

    const match = data.match(/^q:([^:]+):(\d+)$/);
    if (!match) return;

    const requestId = match[1];
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) {
      this.logger.info(`[telegram-bridge] callback_query for unknown request ${requestId}`);
      await this.api.answerCallbackQuery(query.id, "Already answered").catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      return;
    }

    const selectedOption = pending.optionMap.get(data);
    if (!selectedOption) {
      await this.api.answerCallbackQuery(query.id, "Invalid option").catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
      return;
    }

    this.pendingQuestions.delete(requestId);
    await this.api.answerCallbackQuery(query.id, `✓ ${selectedOption}`).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
    if (this.disposed) {
      pending.resolve(null);
      return;
    }
    const answeredEditOpts: Record<string, unknown> = { reply_markup: { inline_keyboard: [] } };
    if (pending.threadId != null) answeredEditOpts.message_thread_id = pending.threadId;
    this.api.editMessageText(this.chatId, pending.messageId, `❓ Answered: ${selectedOption}`, answeredEditOpts)
      .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));

    this.logger.info(`[telegram-bridge] Question ${requestId} answered via Telegram: ${selectedOption}`);
    pending.resolve(selectedOption);
  }

  private startTypingLoop(sessionId: string, threadId: number | null): void {
    if (this.typingLoops.has(sessionId)) return;
    this.turnStartMs.set(sessionId, Date.now());
    const sendAction = () => {
      if (this.getResponseThread(sessionId) !== threadId) return;
      const opts: Record<string, unknown> = {};
      if (threadId != null) opts.message_thread_id = threadId;
      this.api.sendChatAction(this.chatId, "typing", opts).catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
    };
    sendAction();
    const handle = setInterval(sendAction, this.TYPING_INTERVAL_MS);
    this.typingLoops.set(sessionId, handle);
    this.logger.info(`[telegram-bridge] Typing loop started for ${sessionId}`);
  }

  private stopTypingLoop(sessionId: string): number | undefined {
    const handle = this.typingLoops.get(sessionId);
    if (handle !== undefined) {
      clearInterval(handle);
      this.typingLoops.delete(sessionId);
      this.logger.info(`[telegram-bridge] Typing loop stopped for ${sessionId}`);
    }
    const startMs = this.turnStartMs.get(sessionId);
    this.turnStartMs.delete(sessionId);
    return startMs !== undefined ? Date.now() - startMs : undefined;
  }

  handleStreamingChunk(sessionId: string, delta: string): void {
    if (this.streamingGranularity === "off" || this.streamingGranularity === "final-only") {
      this.logger.info(`[telegram-bridge] handleStreamingChunk: skipped (granularity=${this.streamingGranularity})`);
      return;
    }

    const threadId = this.getResponseThread(sessionId);
    if (threadId === undefined) {
      this.logger.info(`[telegram-bridge] handleStreamingChunk: no topic for session ${sessionId} (known sessions: ${this.topicManager.activeSessions.join(",")})`);
      return;
    }

    const turn = this.activeTurns.get(sessionId);
    const state: StreamingState = this.getMatchingStream(sessionId, turn, threadId) ?? {
      threadId, chatId: this.chatId, conversation: this.resolveSession(sessionId)?.conversation, turn,
      messageId: null, accumulatedText: "",
      pendingEdit: null, editing: null, placeholderPromise: null, finishing: false,
    };
    if (state.finishing) return;
    this.streamingState.set(sessionId, state);

    state.accumulatedText += delta;

    if (state.messageId === null && !state.placeholderPromise) {
      const sendOpts: Record<string, unknown> = {};
      if (threadId != null) sendOpts.message_thread_id = threadId;
      state.placeholderPromise = this.api.sendMessage(this.chatId, "…", sendOpts)
        .then((msg) => {
          state.messageId = msg.message_id;
          state.placeholderPromise = null;
          this.scheduleEdit(sessionId, state);
          this.logger.info(`[telegram-bridge] Streaming started for ${sessionId}, placeholder msg=${msg.message_id}`);
          return msg.message_id;
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.info(`[telegram-bridge] Placeholder send error: ${redactToken(msg, this.botToken)}`);
          state.placeholderPromise = null;
          return null;
        });
      return;
    }

    this.scheduleEdit(sessionId, state);
  }

  handleStreamEnd(sessionId: string, finalText: string): void {
    const state = this.streamingState.get(sessionId);
    const threadId = this.getResponseThread(sessionId);
    if (threadId === undefined || (!state && this.streamingGranularity !== "final-only")) return;
    void this.finalizeStream(sessionId, state, threadId, finalText, false);
  }

  private async finalizeStream(
    sessionId: string,
    state: StreamingState | undefined,
    fallbackThread: number | null | undefined,
    text: string,
    detach: boolean,
  ): Promise<void> {
    if (state) {
      if (state.finishing) return;
      state.finishing = true;
      if (state.pendingEdit) clearTimeout(state.pendingEdit);
      state.pendingEdit = null;
      // Terminal events release the slot immediately. A deferred edit keeps only its own placeholder.
      if (detach) this.streamingState.delete(sessionId);
    }
    const chatId = this.chatId;
    const conversation = this.resolveSession(sessionId)?.conversation;
    const generation = this.streamingGeneration;
    const stillCurrent = () => generation === this.streamingGeneration && chatId === this.chatId &&
      conversation === this.resolveSession(sessionId)?.conversation &&
      (!state || (state.chatId === chatId && state.conversation === conversation && this.ownsReplyTopic(sessionId, state.threadId, state.turn)));
    const messageId = state?.placeholderPromise ? await state.placeholderPromise : state?.messageId;
    if (state?.editing) await state.editing;
    if (!stillCurrent() || (!detach && this.streamingState.get(sessionId) !== state)) return;
    if (!detach) this.streamingState.delete(sessionId);
    if (!text.trim()) return;
    const html = markdownToTelegramHtml(truncateMessage(text));
    const logError = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] Final delivery error: ${redactToken(msg, this.botToken)}`);
    };
    if (messageId != null) {
      try {
        await this.api.editMessageText(chatId, messageId, html, { parse_mode: "HTML" });
        return;
      } catch (err: unknown) {
        logError(err);
        // Retry with a new message only if Telegram confirmed the original does not exist.
        if (!detach || !(err instanceof Error && err.message.includes("message to edit not found"))) return;
      }
    }
    if (fallbackThread !== undefined && stillCurrent()) {
      await this.sendToThread(fallbackThread, html, { parse_mode: "HTML" }).catch(logError);
    }
  }

  handleAgentEnd(sessionId: string, finalText?: string): void {
    const turn = this.activeTurns.get(sessionId);
    const threadId = this.getResponseThread(sessionId);
    const elapsedMs = this.stopTypingLoop(sessionId);
    const state = this.getMatchingStream(sessionId, turn, threadId);
    if (turn || state) {
      void this.finalizeStream(sessionId, state, turn ? threadId : undefined, finalText || state?.accumulatedText || "", true);
    }
    if (turn) this.releaseTurn(sessionId, turn, "finished");
    if (threadId === undefined) return;

    const elapsedStr = elapsedMs != null ? `  <i>${(elapsedMs / 1000).toFixed(1)}s</i>` : "";
    this.logger.info(`[telegram-bridge] Agent end for ${sessionId}, elapsed=${elapsedMs}ms`);

    const sendOpts: Record<string, unknown> = { parse_mode: "HTML" };
    if (threadId != null) sendOpts.message_thread_id = threadId;
    this.api.sendMessage(this.chatId, `✅ Done${elapsedStr}`, sendOpts)
      .catch((err: unknown) => console.warn("[telegram]", err instanceof Error ? err.message : err));
  }

  handleTurnFailure(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId);
    const threadId = this.getResponseThread(sessionId);
    const state = this.getMatchingStream(sessionId, turn, threadId);
    this.stopTypingLoop(sessionId);
    if (turn || state) {
      void this.finalizeStream(sessionId, state, turn ? threadId : undefined, "The reply failed. Please retry your message.", true);
    }
    if (turn) this.releaseTurn(sessionId, turn, "finished");
  }

  private getMatchingStream(sessionId: string, turn: TelegramTurn | undefined, threadId: number | null | undefined): StreamingState | undefined {
    const state = this.streamingState.get(sessionId);
    if (!state || (state.turn === turn && state.threadId === threadId && state.chatId === this.chatId &&
                   state.conversation === this.resolveSession(sessionId)?.conversation)) return state;
    if (state.pendingEdit) clearTimeout(state.pendingEdit);
    this.streamingState.delete(sessionId);
    return undefined;
  }

  clearStreamingState(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.stopTypingLoop(sessionId);
      const state = this.streamingState.get(sessionId);
      if (state?.pendingEdit) clearTimeout(state.pendingEdit);
      this.streamingState.delete(sessionId);
      const turn = this.activeTurns.get(sessionId);
      if (turn) this.releaseTurn(sessionId, turn, "cancelled");
      this.logger.info(`[telegram-bridge] Cleared streaming state for ${sessionId}`);
    } else {
      this.streamingGeneration++;
      for (const id of this.typingLoops.keys()) this.stopTypingLoop(id);
      for (const [id, state] of this.streamingState) {
        if (state.pendingEdit) clearTimeout(state.pendingEdit);
        this.logger.info(`[telegram-bridge] Cleared streaming state for ${id}`);
      }
      this.streamingState.clear();
      this.messageQueue.clear();
      for (const [id, turn] of this.activeTurns) this.releaseTurn(id, turn, "cancelled");
    }
  }

  private scheduleEdit(sessionId: string, state: StreamingState): void {
    if (this.streamingState.get(sessionId) !== state || state.messageId === null || state.finishing || state.pendingEdit || state.editing) return;

    state.pendingEdit = setTimeout(() => {
      if (this.streamingState.get(sessionId) === state) this.flushEdit(sessionId);
    }, this.EDIT_THROTTLE_MS);
  }

  private flushEdit(sessionId: string): void {
    const state = this.streamingState.get(sessionId);
    if (!state || state.messageId === null) return;

    state.pendingEdit = null;
    if (state.chatId !== this.chatId || state.conversation !== this.resolveSession(sessionId)?.conversation ||
        !this.ownsReplyTopic(sessionId, state.threadId, state.turn)) return;
    const snapshot = state.accumulatedText;
    const text = markdownToTelegramHtml(truncateMessage(snapshot));
    state.editing = this.api.editMessageText(state.chatId, state.messageId, text, { parse_mode: "HTML" })
      .then(() => {
        this.logger.info(`[telegram-bridge] Throttled edit for ${sessionId}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("message is not modified") || msg.includes("message to edit not found")) {
          this.logger.info(`[telegram-bridge] Edit skipped (${msg.includes("not modified") ? "not modified" : "deleted"}): ${sessionId}`);
        } else {
          this.logger.info(`[telegram-bridge] Edit error: ${redactToken(msg, this.botToken)}`);
        }
      })
      .finally(() => {
        state.editing = null;
        if (state.accumulatedText !== snapshot) this.scheduleEdit(sessionId, state);
      });
  }

  async handleAssistantMessage(
    sessionId: string,
    text: string,
  ): Promise<void> {
    const threadId = this.getResponseThread(sessionId);
    if (threadId === undefined) return;

    // If streaming already sent/edited a message for this turn, skip the duplicate
    if (this.streamingState.has(sessionId) || this.activeTurns.has(sessionId)) return;
    if (this.streamingGranularity === "throttled" || this.streamingGranularity === "final-only") {
      // Streaming modes handle delivery via handleStreamEnd — don't double-send
      return;
    }

    try {
      const sendOpts: Record<string, unknown> = { parse_mode: "HTML" };
      if (threadId != null) sendOpts.message_thread_id = threadId;
      await this.api.sendMessage(this.chatId, markdownToTelegramHtml(text), sendOpts);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.info(
        `[telegram-bridge] sendMessage error: ${redactToken(msg, this.botToken)}`,
      );
    }
  }

  // -----------------------------------------------------------------------
  // Tool call status messages
  // -----------------------------------------------------------------------

  private toolStatusText(toolName: string, args: Record<string, unknown>): string {
    const name = escapeHtml(toolName);
    const filePath = args["file_path"] ?? args["path"] ?? args["filePath"];
    const command = args["command"];
    const pattern = args["pattern"] ?? args["query"];
    const description = args["description"];

    if (typeof filePath === "string") {
      const short = filePath.replace(/\\/g, "/").split("/").slice(-2).join("/");
      return `<b>${name}</b>  <code>${escapeHtml(short)}</code>`;
    }
    if (typeof description === "string" && description.length > 0) {
      const short = description.slice(0, 60);
      return `<b>${name}</b>  <i>${escapeHtml(short)}</i>`;
    }
    if (typeof command === "string") {
      const short = command.slice(0, 60);
      return `<b>${name}</b>  <code>${escapeHtml(short)}</code>`;
    }
    if (typeof pattern === "string") {
      return `<b>${name}</b>  <code>${escapeHtml(pattern.slice(0, 50))}</code>`;
    }
    return `<b>${name}</b>`;
  }

  handleToolStart(
    sessionId: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): void {
    const threadId = this.getResponseThread(sessionId);
    if (threadId === undefined) return;

    // Track this tool under its session so handleStreamEnd can wait for it
    let sessionTools = this.activeToolsBySession.get(sessionId);
    if (!sessionTools) {
      sessionTools = new Set();
      this.activeToolsBySession.set(sessionId, sessionTools);
    }
    sessionTools.add(toolCallId);

    // Safety net: if the tool never resolves, treat it as complete after timeout
    const orphanTimer = setTimeout(() => {
      this.logger.info(`[telegram-bridge] Orphaned tool timeout: ${toolName} (${toolCallId})`);
      this.toolTimeouts.delete(toolCallId);
      this.handleToolEnd(toolCallId, false);
    }, this.ORPHANED_TOOL_TIMEOUT_MS);
    this.toolTimeouts.set(toolCallId, orphanTimer);

    const summary = this.toolStatusText(toolName, args);
    const messageText = `⏳ ${summary}`;

    const sendOpts: Record<string, unknown> = { parse_mode: "HTML" };
    if (threadId != null) sendOpts.message_thread_id = threadId;
    this.api.sendMessage(this.chatId, messageText, sendOpts).then((msg) => {
      if (this.disposed) return;
      const resolvedThreadId = threadId ?? null;
      const tool: ActiveTool = {
        messageId: msg.message_id,
        threadId: resolvedThreadId,
        toolName,
        summary,
        startMs: Date.now(),
      };
      this.logger.info(`[telegram-bridge] Tool start: ${toolName} (${toolCallId})`);
      const pending = this.pendingToolEnds.get(toolCallId);
      if (pending) {
        this.pendingToolEnds.delete(toolCallId);
        const icon = pending.isError ? "❌" : "✅";
        const durationStr = pending.durationMs != null
          ? `  <i>${(pending.durationMs / 1000).toFixed(1)}s</i>`
          : "";
        const editOpts: Record<string, unknown> = { parse_mode: "HTML" };
        if (resolvedThreadId != null) editOpts.message_thread_id = resolvedThreadId;
        this.api.editMessageText(this.chatId, msg.message_id, `${icon} ${summary}${durationStr}`, editOpts).catch((err: unknown) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.info(`[telegram-bridge] Tool end (deferred) edit error: ${redactToken(errMsg, this.botToken)}`);
        }).finally(() => {
          this._removeFromSessionTools(toolCallId);
        });
      } else {
        this.activeTools.set(toolCallId, tool);
      }
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] Tool start send error: ${redactToken(msg, this.botToken)}`);
      this._removeFromSessionTools(toolCallId);
    });
  }

  handleToolEnd(
    toolCallId: string,
    isError: boolean,
    durationMs?: number,
  ): void {
    if (this.disposed) return;
    const tool = this.activeTools.get(toolCallId);
    if (!tool) {
      this.pendingToolEnds.set(toolCallId, { isError, durationMs });
      return;
    }
    this.activeTools.delete(toolCallId);

    const icon = isError ? "❌" : "✅";
    const durationStr = durationMs != null
      ? `  <i>${(durationMs / 1000).toFixed(1)}s</i>`
      : "";
    const newText = `${icon} ${tool.summary}${durationStr}`;

    const editOpts: Record<string, unknown> = { parse_mode: "HTML" };
    if (tool.threadId != null) editOpts.message_thread_id = tool.threadId;
    this.api.editMessageText(this.chatId, tool.messageId, newText, editOpts).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.info(`[telegram-bridge] Tool end edit error: ${redactToken(msg, this.botToken)}`);
    });

    this._removeFromSessionTools(toolCallId);
  }

  private _removeFromSessionTools(toolCallId: string): void {
    const timer = this.toolTimeouts.get(toolCallId);
    if (timer) {
      clearTimeout(timer);
      this.toolTimeouts.delete(toolCallId);
    }
    for (const [sessionId, toolSet] of this.activeToolsBySession) {
      if (toolSet.has(toolCallId)) {
        toolSet.delete(toolCallId);
        if (toolSet.size === 0) {
          this.activeToolsBySession.delete(sessionId);
        }
        break;
      }
    }
  }
}
