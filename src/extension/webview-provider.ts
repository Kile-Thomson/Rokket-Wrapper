import * as vscode from "vscode";
import { discoverModels } from "./model-discovery";
import { selectModel, validEffort, type Backend, type SelectableModel } from "./model-catalog";
import type { Effort } from "../shared/types";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { ClaudeCodeProvider } from "./provider/ClaudeCodeProvider";
import { CodexProvider } from "./provider/CodexProvider";
import type { IAgentProvider } from "./provider/IAgentProvider";

import type { ExtensionToWebviewMessage, PromptBlockReason } from "../shared/types";
import { TopicManager, type TopicManagerLogger } from "./telegram/topicManager";
import { TelegramApi, redactToken, TelegramNotForumError } from "./telegram/api";
import { loadTelegramConfig } from "./telegram/config";
import { TelegramBridge } from "./telegram/bridge";
import { TranscriptionError } from "./openai/transcribe";
import { transcribeWithProvider, validateApiKey, type TranscriptionProvider } from "./transcription/providers";
import { getTranscriptionApiKey, setTranscriptionApiKey, getVoiceProvider, getAzureRegion } from "./transcription/config";
import { AudioRecorder } from "./transcription/recorder";
import { getWebviewHtml } from "./html-generator";
import { WorkflowFsWatcher } from "./workflow-fs-watcher";
import { ConversationHistory, generateConversationId, type ConversationRecord, type HistoryMessage } from "./history";
import { downloadAndInstallUpdate, dismissUpdateVersion } from "./update-checker";

// ============================================================
// WebviewProvider — manages one Claude Code session per webview panel/sidebar
// ============================================================

export interface StatusBarUpdate {
  isStreaming: boolean;
  model?: string;
  cost?: number;
}

interface RestoreState {
  finish: (restored: boolean) => void;
  provider: IAgentProvider | null;
  completed: boolean;
}

interface PromptPreparation {
  unadmittedPromptId?: string;
}

interface SessionState {
  provider: IAgentProvider | null;
  webview: vscode.Webview | null;
  panel: vscode.WebviewPanel | null;
  isStreaming: boolean;
  pendingPrompt: PromptPreparation | null;
  deliveryEpoch: symbol;
  restore: RestoreState | null;
  restoreReady?: Promise<boolean>;
  launchOnTelegram: boolean;
  workingDir?: string;
  providerFailed: boolean;
  accumulatedCost: number;
  costEpoch?: string;
  messageHandlerDisposable: vscode.Disposable | null;
  launchPromise: Promise<boolean> | null;
  selectedModel: string | null;
  selectedBackend: "claude-code" | "codex";
  selectedEffort: Effort | null;
  selectionLoaded?: boolean;
  modelChoiceRequired?: boolean;
  activeModel: string | null;
  conversationId: string | null;
  conversationMessages: HistoryMessage[];
  currentAssistantText: string;
  lastUserMessage: string | null;
  /** Live workflow disk watcher — null until a claude-code provider launches. */
  workflowFsWatcher: WorkflowFsWatcher | null;
}

function createSessionState(): SessionState {
  return {
    provider: null,
    webview: null,
    panel: null,
    isStreaming: false,
    pendingPrompt: null,
    deliveryEpoch: Symbol(),
    restore: null,
    launchOnTelegram: false,
    providerFailed: false,
    accumulatedCost: 0,
    messageHandlerDisposable: null,
    launchPromise: null,
    selectedModel: null,
    selectedBackend: "claude-code",
    selectedEffort: null,
    activeModel: null,
    conversationId: null,
    conversationMessages: [],
    currentAssistantText: "",
    lastUserMessage: null,
    workflowFsWatcher: null,
  };
}

function finishRestore(session: SessionState, restored: boolean): void {
  const restore = session.restore;
  if (!restore) return;
  session.restore = null;
  // Keep a failed restore unavailable to both callers until New Conversation or a successful restore.
  if (restored) session.restoreReady = undefined;
  else session.deliveryEpoch = Symbol();
  restore.finish(restored);
}

function cleanupSessionState(session: SessionState): void {
  session.pendingPrompt = null;
  finishRestore(session, false);
  session.provider?.stop().catch(() => { /* best effort */ });
  session.provider = null;
  session.messageHandlerDisposable?.dispose();
  session.messageHandlerDisposable = null;
  session.workflowFsWatcher?.dispose();
  session.workflowFsWatcher = null;
}

function cliModel(id: string | null): string | null {
  return id === "codex" ? null : id;
}

function promptBlock(session: SessionState): PromptBlockReason | null {
  if (session.restoreReady) return "restore";
  return session.modelChoiceRequired ? "model" : null;
}

function workflowPostTarget(session: SessionState): vscode.Webview {
  // The watcher uses only postMessage. Follow the current view without retaining a disposed one.
  return { postMessage: (message: ExtensionToWebviewMessage) => session.webview?.postMessage(message) ?? Promise.resolve(false) } as vscode.Webview;
}

function approvedCliPaths(config: vscode.WorkspaceConfiguration): { claude: string; codex: string } {
  // Discovery runs executables on chat startup. Never read merged workspace settings here.
  const approved = (key: string, fallback: string) => {
    const value = config.inspect<string>(key)?.globalValue;
    return typeof value === "string" && value.trim() ? value : fallback;
  };
  return { claude: approved("claudeCodePath", "claude"), codex: approved("codexPath", "codex") };
}

const CLAUDE_CODE_COMMANDS = [
  { name: "compact", description: "Compact conversation context", source: "claude-code" },
  { name: "help", description: "Show available commands", source: "claude-code" },
  { name: "status", description: "Show current session status", source: "claude-code" },
  { name: "clear", description: "Clear conversation history", source: "claude-code" },
  { name: "config", description: "View or change settings", source: "claude-code" },
  { name: "review", description: "Review code changes", source: "claude-code" },
  { name: "init", description: "Initialize CLAUDE.md for this project", source: "claude-code" },
  { name: "bug", description: "Report a bug", source: "claude-code" },
  { name: "doctor", description: "Check Claude Code health", source: "claude-code" },
];

export class RokketWrapperWebviewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "rokketWrapper.sidebarView";
  private webviewView?: vscode.WebviewView;
  private sidebarViewDisposable?: vscode.Disposable;
  private sessions: Map<string, SessionState> = new Map();
  private output: vscode.OutputChannel;
  private catalog: SelectableModel[] = [];
  private discovery?: { key: string; expires: number; result: Promise<SelectableModel[]> };

  private async loadModels(session: SessionState): Promise<SelectableModel[]> {
    const config = vscode.workspace.getConfiguration("rokketWrapper");
    const { claude, codex } = approvedCliPaths(config);
    const key = JSON.stringify([claude, codex]);
    if (!this.discovery || this.discovery.key !== key || this.discovery.expires < Date.now()) {
      this.discovery = { key, expires: Date.now() + 60_000, result: discoverModels(claude, codex) };
    }
    const discovery = this.discovery;
    const models = await discovery.result;
    if (this.discovery !== discovery) return this.loadModels(session);
    if (this.catalog !== models) {
      this.catalog = models;
      for (const open of this.sessions.values()) {
        if (!open.selectionLoaded) continue;
        const model = this.modelInfo(open);
        open.selectedEffort = validEffort(model ?? undefined, open.selectedEffort);
        if (open.provider) open.provider.effort = open.selectedEffort;
        if (open.webview) {
          this.postToWebview(open.webview, { type: "available_models", models });
          this.postToWebview(open.webview, { type: "state", data: { model, thinkingLevel: open.selectedEffort ?? "off" } });
        }
      }
    }
    if (!session.selectionLoaded) {
      const saved = this.context.globalState.get<string>(RokketWrapperWebviewProvider.LAST_MODEL_KEY) ?? null;
      const preferred = config.get<Backend>("agentProvider", "claude-code");
      const selection = this.context.globalState.get<{ id: string; backend: Backend }>(RokketWrapperWebviewProvider.LAST_MODEL_SELECTION_KEY);
      const selected = selection && selection.id === saved && (selection.backend === "codex" || selection.backend === "claude-code")
        ? this.modelForBackend(saved, selection.backend)
        : selectModel(models, saved);
      session.modelChoiceRequired = saved !== null && !selected;
      session.selectedModel = selected?.id ?? null;
      session.selectedBackend = selected?.agentBackend ?? preferred;
      session.selectedEffort = validEffort(selected, this.context.globalState.get(RokketWrapperWebviewProvider.LAST_THINKING_KEY));
      session.selectionLoaded = true;
    }
    return models;
  }

  private modelInfo(session: SessionState, id = session.selectedModel ?? session.activeModel) {
    return this.modelForBackend(id, session.selectedBackend) ?? null;
  }

  private modelForBackend(id: string | null, backend: Backend): SelectableModel | undefined {
    const exact = this.catalog.find(model => model.id === id && model.agentBackend === backend);
    if (exact) return exact;
    const fallback = selectModel([], id, backend);
    return fallback && { ...fallback, agentBackend: backend, provider: backend === "codex" ? "OpenAI" : "Claude Code CLI" };
  }
  private sessionCounter = 0;
  private sidebarSessionId: string | null = null;
  private statusCallback?: (status: StatusBarUpdate) => void;
  private lastStatus: StatusBarUpdate = { isStreaming: false };
  private tempDir: string | null = null;
  private topicManager: TopicManager | null = null;
  private bridge: TelegramBridge | null = null;
  private recorder = new AudioRecorder();
  private history!: ConversationHistory;
  private resolvedExtensionVersion: string | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly context: vscode.ExtensionContext,
    output?: vscode.OutputChannel
  ) {
    this.output = output ?? vscode.window.createOutputChannel("RokketWrapper");
    this.history = new ConversationHistory(this.context.globalState);
  }

  // ----------------------------------------------------------------
  // Telegram integration
  // ----------------------------------------------------------------

  private async getOrCreateTopicManager(): Promise<TopicManager> {
    if (this.topicManager) return this.topicManager;

    const config = vscode.workspace.getConfiguration("rokketWrapper");
    const telegramConfig = await loadTelegramConfig(this.context.secrets, config);
    if (!telegramConfig) {
      throw new Error("Telegram not configured. Run Telegram Setup first.");
    }

    const api = new TelegramApi(telegramConfig.botToken);
    const logger: TopicManagerLogger = {
      info: (msg: string) => this.output.appendLine(`[telegram-topic] ${msg}`),
      warn: (msg: string) => this.output.appendLine(`[telegram-topic] WARN: ${msg}`),
    };
    this.topicManager = new TopicManager(
      api,
      telegramConfig.chatId,
      vscode.env.machineId,
      logger,
      this.context.globalState,
      async (newChatId: number) => {
        this.bridge?.setChatId(newChatId);
        try {
          await vscode.workspace
            .getConfiguration("rokketWrapper")
            .update("telegramGroupId", newChatId, vscode.ConfigurationTarget.Global);
          this.output.appendLine(`[telegram-topic] Persisted migrated group id ${newChatId}`);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.output.appendLine(`[telegram-topic] WARN: failed to persist migrated group id: ${msg}`);
        }
      },
    );

    const bridgeLogger: TopicManagerLogger = {
      info: (msg: string) => this.output.appendLine(`[telegram-bridge] ${msg}`),
      warn: (msg: string) => this.output.appendLine(`[telegram-bridge] WARN: ${msg}`),
    };
    this.bridge = new TelegramBridge(
      api,
      this.topicManager,
      (sessionId: string) => {
        const s = this.sessions.get(sessionId);
        if (!s) return undefined;
        return {
          // Preserve the conversation and restore gate while the bridge waits for reattachment.
          client: s.webview && (s.provider || s.launchOnTelegram) ? {
            abort: () => this.abortSession(s, sessionId),
            prompt: (message: string, images?: import("./telegram/bridge").BridgeImage[]) =>
              this.withPromptPreparation(sessionId, async isCurrent => {
                if ((s.launchPromise || !s.provider) && !await this.launchProvider(sessionId, s.workingDir)) {
                  throw new Error("Provider did not start.");
                }
                if (!isCurrent() || !s.provider) throw new Error("Telegram prompt was canceled.");
                await this.promptProvider(s, message, images);
                if (!isCurrent()) throw new Error("Telegram prompt was canceled.");
              }, { telegram: true }),
          } : null,
          isStreaming: s.isStreaming || s.pendingPrompt !== null,
          conversation: s.deliveryEpoch,
          restoreReady: s.restoreReady,
        };
      },
      bridgeLogger,
      telegramConfig.botToken,
      telegramConfig.chatId,
      async (audioBuffer: Buffer) => {
        const cfg = vscode.workspace.getConfiguration("rokketWrapper");
        const provider = getVoiceProvider(cfg);
        const apiKey = await getTranscriptionApiKey(this.context.secrets, provider);
        if (!apiKey) throw new TranscriptionError(`No API key set for voice provider "${provider}"`);
        const azureRegion = getAzureRegion(cfg);
        return transcribeWithProvider({ provider, apiKey, azureRegion }, audioBuffer, "voice.ogg");
      },
    );
    this.bridge.setStreamingGranularity(telegramConfig.streamingGranularity);
    if (telegramConfig.ownerId) this.bridge.setOwnerId(telegramConfig.ownerId);
    if (telegramConfig.projectSearchDirs.length > 0) {
      this.bridge.setProjectSearchDirs(telegramConfig.projectSearchDirs);
    }
    this.bridge.setOnLaunchRequest(async (folderPath) => {
      await this.handleTelegramLaunch(folderPath);
    });
    this.bridge.setOnInboundMessage((sessionId, text, images, opts) => {
      // General-topic messages are routed to the leader session but not mirrored
      // into its webview transcript (they aren't part of that conversation's view).
      if (opts?.isGeneralTopic) return;
      const session = this.sessions.get(sessionId);
      const webview = session?.webview;
      if (webview) {
        this.postToWebview(webview, {
          type: "telegram_user_message",
          text,
          images: images?.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
        });
      }
    });
    this.bridge.setOnRestartRequest(async (sessionId) => {
      const session = this.sessions.get(sessionId);
      if (!session?.webview || session.restore) return false;
      if (!session.launchPromise && session.provider && session.selectedBackend === "codex") {
        // Codex starts a new process for every prompt; abort without discarding its thread.
        await this.abortSession(session, sessionId);
        this.markProviderRunning(session);
        return true;
      }
      return this.launchProvider(sessionId);
    });

    return this.topicManager;
  }

  async handleTelegramSyncToggle(sessionId: string, webview: vscode.Webview): Promise<void> {
    let tm: TopicManager;
    try {
      tm = await this.getOrCreateTopicManager();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[telegram-sync] Config error: ${msg}`);
      vscode.window.showInformationMessage(msg);
      return;
    }

    const existing = tm.getTopicForSession(sessionId);
    try {
      if (existing !== undefined) {
        await tm.syncOff(sessionId);
        this.postToWebview(webview, { type: "state", data: { telegramSyncActive: false } } as any);
        this.output.appendLine(`[telegram-sync] Sync off for session ${sessionId}`);
        if (this.bridge) {
          // Only reassign the General-topic leader when the departing session was the leader.
          if (this.bridge.getGeneralSessionId() === sessionId) {
            const remaining = tm.activeSessions;
            this.bridge.setGeneralSession(remaining.length > 0 ? remaining[0] : null);
          }
          if (tm.activeSessions.length === 0) {
            this.bridge.stopPolling();
          }
        }
      } else {
        const folderName = vscode.workspace.workspaceFolders?.[0]?.name ?? "Untitled";
        await tm.syncOn(sessionId, folderName);
        this.postToWebview(webview, { type: "state", data: { telegramSyncActive: true } } as any);
        this.output.appendLine(`[telegram-sync] Sync on for session ${sessionId}`);
        if (this.bridge) {
          this.bridge.startPolling();
          // First synced session becomes the General-topic leader.
          if (!this.bridge.getGeneralSessionId()) {
            this.bridge.setGeneralSession(sessionId);
          }
        }
      }
    } catch (err: unknown) {
      if (err instanceof TelegramNotForumError) {
        this.output.appendLine(
          "[telegram-sync] Group is not a forum — Topics not enabled; prompting user to enable Topics",
        );
        vscode.window.showWarningMessage(
          "Telegram sync couldn't create a topic because your group doesn't have Topics enabled. " +
            'Open your Telegram group → Edit → turn on "Topics", then click the sync button again.',
        );
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const config = vscode.workspace.getConfiguration("rokketWrapper");
      const telegramConfig = await loadTelegramConfig(this.context.secrets, config);
      const redacted = telegramConfig ? redactToken(msg, telegramConfig.botToken) : msg;
      this.output.appendLine(`[telegram-sync] Error: ${redacted}`);
    }
  }

  /** Persist the Telegram owner id and live-update the running bridge. */
  private async setTelegramOwnerIdConfig(ownerId: number): Promise<void> {
    const config = vscode.workspace.getConfiguration("rokketWrapper");
    await config.update("telegramOwnerId", ownerId, vscode.ConfigurationTarget.Global);
    if (this.bridge) {
      this.bridge.setOwnerId(ownerId || null);
    }
  }

  /** globalState flag handing a Telegram-initiated launch to the new window. */
  private static readonly PENDING_LAUNCH_KEY = "gsd.telegramPendingLaunch";

  /**
   * Opens a project folder in a new VS Code window in response to a Telegram
   * launch command. Writes a short-lived pending flag so the new window's
   * session auto-enables Telegram sync once its agent boots.
   */
  private async handleTelegramLaunch(folderPath: string): Promise<void> {
    const resolved =
      folderPath === "~"
        ? os.homedir()
        : folderPath.startsWith("~/")
          ? path.join(os.homedir(), folderPath.slice(2))
          : path.resolve(folderPath);

    if (!fs.existsSync(resolved)) {
      throw new Error(`Folder not found: ${resolved}`);
    }

    const pending = { folderPath: resolved, timestamp: Date.now() };
    await this.context.globalState.update(RokketWrapperWebviewProvider.PENDING_LAUNCH_KEY, pending);
    this.output.appendLine(`[telegram-launch] Pending launch written for ${resolved}`);

    const uri = vscode.Uri.file(resolved);
    await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
  }

  /**
   * Consumes a pending Telegram launch flag if this freshly-opened window
   * matches it (and it's fresh, < 120s old), auto-enabling Telegram sync so a
   * topic appears for the launched project. No-op when no flag is pending.
   */
  async checkPendingTelegramLaunch(webview: vscode.Webview, sessionId: string): Promise<void> {
    const pending = this.context.globalState.get<{ folderPath: string; timestamp: number }>(
      RokketWrapperWebviewProvider.PENDING_LAUNCH_KEY,
    );
    if (!pending) return;

    // Stale flag — discard so a later window doesn't accidentally consume it.
    const age = Date.now() - pending.timestamp;
    if (age > 120_000) {
      await this.context.globalState.update(RokketWrapperWebviewProvider.PENDING_LAUNCH_KEY, undefined);
      return;
    }

    const currentFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!currentFolder) return;

    // Normalize for Windows case-insensitivity and mixed separators.
    const normalize = (p: string) => p.replace(/\\/g, "/").toLowerCase();
    if (normalize(currentFolder) !== normalize(pending.folderPath)) return;

    await this.context.globalState.update(RokketWrapperWebviewProvider.PENDING_LAUNCH_KEY, undefined);
    this.output.appendLine(`[telegram-launch] Auto-syncing for launched folder ${currentFolder}`);
    await this.handleTelegramSyncToggle(sessionId, webview);
  }

  // ----------------------------------------------------------------
  // Voice transcription
  // ----------------------------------------------------------------

  private async handleVoiceTranscription(audioBuffer: Buffer, webview: vscode.Webview): Promise<void> {
    try {
      this.output.appendLine(`[voice] Buffer received: ${audioBuffer.length} bytes`);
      if (audioBuffer.length < 1000) {
        this.output.appendLine(`[voice] Recording too short (${audioBuffer.length} bytes) — dropping`);
        this.postToWebview(webview, { type: "voice_error", message: "Recording too short — no audio captured." } as any);
        return;
      }
      const config = vscode.workspace.getConfiguration("rokketWrapper");
      const provider = getVoiceProvider(config);
      this.output.appendLine(`[voice] Transcribing with provider: ${provider}`);
      const apiKey = await getTranscriptionApiKey(this.context.secrets, provider);
      if (!apiKey) {
        this.output.appendLine(`[voice] No API key set for provider: ${provider}`);
        this.postToWebview(webview, { type: "voice_error", message: `No API key set for ${provider}. Open voice settings to configure.` } as any);
        return;
      }
      const text = await transcribeWithProvider(
        { provider, apiKey, azureRegion: getAzureRegion(config) },
        audioBuffer,
        "voice.wav",
      );
      if (!text.trim()) {
        this.postToWebview(webview, { type: "voice_error", message: "No speech detected. Try again." } as any);
        return;
      }
      this.postToWebview(webview, { type: "voice_transcription", text } as any);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[voice] Transcription error: ${msg}`);
      this.postToWebview(webview, { type: "voice_error", message: msg } as any);
    }
  }

  private async handleStartRecording(webview: vscode.Webview): Promise<void> {
    try {
      await this.recorder.start();
      this.postToWebview(webview, { type: "voice_recording_started" } as any);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[voice] Recording start error: ${msg}`);
      this.postToWebview(webview, { type: "voice_error", message: msg } as any);
    }
  }

  private async handleStopRecording(webview: vscode.Webview): Promise<void> {
    try {
      this.postToWebview(webview, { type: "voice_recording_stopped" } as any);
      const audioBuffer = await this.recorder.stop();
      await this.handleVoiceTranscription(audioBuffer, webview);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[voice] Recording stop error: ${msg}`);
      this.postToWebview(webview, { type: "voice_error", message: msg } as any);
    }
  }

  private async sendVoiceConfig(webview: vscode.Webview): Promise<void> {
    const config = vscode.workspace.getConfiguration("rokketWrapper");
    const provider = getVoiceProvider(config);
    const azureRegion = getAzureRegion(config);
    const [openaiKey, azureKey, xaiKey] = await Promise.all([
      getTranscriptionApiKey(this.context.secrets, "openai"),
      getTranscriptionApiKey(this.context.secrets, "azure"),
      getTranscriptionApiKey(this.context.secrets, "xai"),
    ]);
    this.postToWebview(webview, {
      type: "voice_config",
      provider,
      hasOpenaiKey: !!openaiKey,
      hasAzureKey: !!azureKey,
      hasXaiKey: !!xaiKey,
      azureRegion,
    } as any);
    const validations = await Promise.all([
      openaiKey ? validateApiKey("openai", openaiKey).catch(() => false) : Promise.resolve(undefined),
      azureKey ? validateApiKey("azure", azureKey, { azureRegion }).catch(() => false) : Promise.resolve(undefined),
      xaiKey ? validateApiKey("xai", xaiKey).catch(() => false) : Promise.resolve(undefined),
    ]);
    this.postToWebview(webview, {
      type: "voice_config",
      provider,
      hasOpenaiKey: !!openaiKey,
      hasAzureKey: !!azureKey,
      hasXaiKey: !!xaiKey,
      openaiKeyVerified: validations[0] as boolean | undefined,
      azureKeyVerified: validations[1] as boolean | undefined,
      xaiKeyVerified: validations[2] as boolean | undefined,
      azureRegion,
    } as any);
  }

  private async setVoiceProviderConfig(provider: string): Promise<void> {
    const config = vscode.workspace.getConfiguration("rokketWrapper");
    await config.update("voiceTranscriptionProvider", provider, vscode.ConfigurationTarget.Global);
  }

  private async setVoiceApiKeyConfig(provider: string, key: string): Promise<void> {
    await setTranscriptionApiKey(this.context.secrets, provider as TranscriptionProvider, key);
  }

  private async setVoiceRegionConfig(regionType: "azure", value: string): Promise<void> {
    const trimmed = value.trim();
    if (!trimmed) return;
    const config = vscode.workspace.getConfiguration("rokketWrapper");
    await config.update("azureSpeechRegion", trimmed, vscode.ConfigurationTarget.Global);
  }

  // ----------------------------------------------------------------
  // Session management
  // ----------------------------------------------------------------

  private getSession(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = createSessionState();
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private cleanupSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.bridge?.clearStreamingState(sessionId);
      cleanupSessionState(session);
      this.sessions.delete(sessionId);
    }
  }

  // ----------------------------------------------------------------
  // vscode.WebviewViewProvider
  // ----------------------------------------------------------------

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.sidebarViewDisposable?.dispose();
    this.webviewView = webviewView;

    const previousId = this.sidebarSessionId;
    const existing = previousId !== null && this.sessions.has(previousId);
    const sessionId = existing ? previousId : `sidebar-${++this.sessionCounter}`;
    this.sidebarSessionId = sessionId;
    const session = this.getSession(sessionId);
    if (existing) this.output.appendLine(`[${sessionId}] Sidebar re-resolved; reusing existing session`);

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), this.extensionUri],
    };
    webviewView.webview.html = getWebviewHtml(this.extensionUri, webviewView.webview, sessionId, this.getExtensionVersion());
    this.setupWebviewMessageHandling(webviewView.webview, sessionId);
    if (session.provider) this._bindProviderListeners(session.provider, sessionId, session.selectedBackend);
    this.sidebarViewDisposable = webviewView.onDidDispose(() => {
      if (this.webviewView !== webviewView) return;
      this.webviewView = undefined;
      this.sidebarViewDisposable?.dispose();
      this.sidebarViewDisposable = undefined;
      // The view is transient; keep the conversation, selection and cost epoch for its replacement.
      session.webview = null;
      session.messageHandlerDisposable?.dispose();
      session.messageHandlerDisposable = null;
    });
    // The HTML rebuild above wipes any rendered live-workflow cards. Replay the
    // last snapshot of each tracked run into the fresh webview so in-flight and
    // completed cards survive a sidebar hide/show.
    session.workflowFsWatcher?.rebindWebview(workflowPostTarget(session));
  }

  openInTab(): void {
    const sessionId = `panel-${++this.sessionCounter}`;
    const panel = vscode.window.createWebviewPanel(
      "rokketWrapperPanel", "RokketWrapper", vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), this.extensionUri],
      }
    );
    this.getSession(sessionId).panel = panel;
    panel.webview.html = getWebviewHtml(this.extensionUri, panel.webview, sessionId, this.getExtensionVersion());
    this.setupWebviewMessageHandling(panel.webview, sessionId);
    panel.onDidDispose(() => {
      this.getSession(sessionId).panel = null;
      this.cleanupSession(sessionId);
    });
  }

  focus(): void {
    if (this.webviewView) this.webviewView.show(true);
    this.broadcastConfig();
  }

  onConfigChanged(): void {
    this.broadcastConfig();
  }

  onStatusUpdate(callback: (status: StatusBarUpdate) => void): void {
    this.statusCallback = callback;
  }

  private emitStatus(update: Partial<StatusBarUpdate>): void {
    this.lastStatus = { ...this.lastStatus, ...update };
    this.statusCallback?.(this.lastStatus);
  }

  // ----------------------------------------------------------------
  // Provider launch and event binding
  // ----------------------------------------------------------------

  private finishCancelledTurn(session: SessionState, sessionId: string, wasPreparing = false): void {
    this.bridge?.clearStreamingState(sessionId);
    session.currentAssistantText = "";
    session.lastUserMessage = null;
    if (!session.isStreaming && !wasPreparing) return;
    session.isStreaming = false;
    this.emitStatus({ isStreaming: false });
    this.postTurnPacket(session, { type: "agent_end", messages: [] });
  }

  private async abortSession(session: SessionState, sessionId: string): Promise<void> {
    const wasPreparing = this.cancelPromptPreparation(session);
    const wasLaunchingRestore = session.restore !== null && session.launchPromise !== null;
    this.finishSessionRestore(session, false);
    this.finishCancelledTurn(session, sessionId, wasPreparing);
    if (wasLaunchingRestore) this.postTurnPacket(session, { type: "process_status", status: "stopped" });
    await session.provider?.abort();
  }

  private postPromptBlock(session: SessionState): void {
    this.postToWebview(session.webview, {
      type: "state", data: { promptBlock: promptBlock(session), restoreActive: session.restore !== null },
    });
  }

  private rejectPrompt(session: SessionState, reason: PromptBlockReason | "busy", promptId?: string): void {
    this.postToWebview(session.webview, {
      type: "prompt_blocked", reason, ...(promptId === undefined ? {} : { promptId }),
    } satisfies ExtensionToWebviewMessage);
  }

  private cancelPromptPreparation(session: SessionState): boolean {
    const pending = session.pendingPrompt;
    session.pendingPrompt = null;
    if (pending?.unadmittedPromptId !== undefined) {
      this.rejectPrompt(session, "busy", pending.unadmittedPromptId);
    }
    return pending !== null;
  }

  private finishSessionRestore(session: SessionState, restored: boolean): void {
    const restore = session.restore;
    if (!restore) return;
    finishRestore(session, restored);
    if (!restored) {
      session.launchPromise = null;
      const provider = restore.provider;
      if (provider && session.provider === provider) {
        // An incomplete summary may already have a CLI thread ID. Discard it and ignore late events.
        session.provider = null;
        session.activeModel = null;
        void provider.stop().catch(() => {});
      }
    }
    this.postPromptBlock(session);
  }

  private async withPromptPreparation(
    sessionId: string,
    run: (isCurrent: () => boolean, prompt: PromptPreparation) => Promise<void>,
    options: { telegram?: boolean; replacingConversation?: boolean; local?: { promptId?: string } } = {},
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (session.pendingPrompt || (options.replacingConversation ? session.restore !== null : session.isStreaming)) {
      const detail = "Wait for this reply to finish or stop it before sending another prompt.";
      if (options.telegram) throw new Error(detail);
      if (options.local) this.rejectPrompt(session, "busy", options.local.promptId);
      else void vscode.window.showInformationMessage(detail);
      if (options.replacingConversation) this.postPromptBlock(session);
      return;
    }
    // Reserve the turn before any launch or CLI preparation can yield.
    const prompt: PromptPreparation = { unadmittedPromptId: options.local?.promptId };
    session.pendingPrompt = prompt;
    let restore: RestoreState | undefined;
    if (options.replacingConversation) {
      finishRestore(session, false);
      session.deliveryEpoch = Symbol();
      let finish!: RestoreState["finish"];
      session.restoreReady = new Promise<boolean>(resolve => { finish = resolve; });
      session.restore = restore = { finish, provider: null, completed: false };
      this.postPromptBlock(session);
    }
    const isCurrent = () => this.sessions.get(sessionId) === session && session.pendingPrompt === prompt;
    try {
      await run(isCurrent, prompt);
    } catch (err: unknown) {
      if (isCurrent()) this.reportProviderFailure(session, sessionId, err, "prompt");
      if (options.telegram) throw err;
    } finally {
      if (isCurrent()) {
        session.pendingPrompt = null;
        if (restore && session.restore === restore && (restore.completed || !session.isStreaming)) {
          this.finishSessionRestore(session, restore.completed);
        }
      }
    }
  }

  private markProviderRunning(session: SessionState): void {
    session.providerFailed = false;
    this.postTurnPacket(session, { type: "process_status", status: "running" });
  }

  private requireModelChoice(session: SessionState, webview: vscode.Webview | null): boolean {
    if (!session.modelChoiceRequired) return false;
    // The panel is ready for model selection, but no provider can accept a prompt yet.
    this.postToWebview(webview, { type: "available_models", models: this.catalog });
    this.postToWebview(webview, { type: "state", data: { model: null, thinkingLevel: "off", promptBlock: "model" } });
    this.postTurnPacket(session, { type: "process_status", status: "running" });
    void vscode.window.showInformationMessage(
      "RokketWrapper could not identify the provider for your saved model. Use Select model or the Change model button in the chat header, then try again.",
    );
    return true;
  }

  private async promptProvider(session: SessionState, text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    const provider = session.provider;
    if (!provider) return;
    if (session.providerFailed) this.markProviderRunning(session);
    await provider.prompt(text, images);
  }

  private reportProviderFailure(session: SessionState, sessionId: string, err: unknown, phase: "start" | "prompt"): void {
    if (session.providerFailed) return;
    session.providerFailed = true;
    if (this.cancelPromptPreparation(session) && !session.isStreaming) {
      this.postTurnPacket(session, { type: "agent_end", messages: [] });
    }
    this.finishSessionRestore(session, false);
    session.isStreaming = false;
    session.currentAssistantText = "";
    session.lastUserMessage = null;
    this.emitStatus({ isStreaming: false });
    this.bridge?.clearStreamingState(sessionId);
    if (!session.provider) {
      session.workflowFsWatcher?.onProcessExit();
      session.workflowFsWatcher = null;
    }

    const message = err instanceof Error ? err.message : String(err);
    const name = session.selectedBackend === "codex" ? "Codex" : "Claude Code";
    const install = session.selectedBackend === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
    this.output.appendLine(`[${sessionId}] ${name} ${phase} error: ${message}`);
    const isNotFound = /ENOENT|CLI not found/i.test(message);
    const reason = phase === "start" ? `Could not start ${name}` : `${name} could not complete the prompt`;
    const hint = isNotFound ? `Install with npm install -g ${install}, then reload VS Code. ` : "";
    const recovery = session.restoreReady
      ? "Reopen the saved conversation or start a new conversation before sending a prompt."
      : "Select Restart and resend your prompt.";
    this.postTurnPacket(session, {
      type: "process_exit", code: null, signal: null,
      detail: `${reason}: ${message}. ${hint}${recovery}`,
    });
    this.postTurnPacket(session, { type: "process_status", status: "crashed" });
  }

  private resetConversationCost(session: SessionState): void {
    session.accumulatedCost = 0;
    this.emitStatus({ isStreaming: false, cost: 0 });
  }

  private launchProvider(sessionId: string, cwd?: string, restore?: RestoreState): Promise<boolean> {
    const session = this.getSession(sessionId);
    const existing = session.launchPromise;
    if (existing) return existing;
    const isCurrent = () => this.sessions.get(sessionId) === session && session.launchPromise === promise;
    const promise: Promise<boolean> = Promise.resolve()
      .then(() => isCurrent() && this._doLaunchProvider(sessionId, cwd, isCurrent, restore))
      .finally(() => { if (isCurrent()) session.launchPromise = null; });
    session.launchPromise = promise;
    return promise;
  }

  private _bindProviderListeners(provider: IAgentProvider, sessionId: string, agentBackend: "claude-code" | "codex" = "claude-code"): void {
    // Remove any existing listeners to avoid duplicates on re-resolve
    provider.removeAllListeners();

    provider.on("log", (msg: string) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      this.output.appendLine(`[${sessionId}] ${msg}`);
    });

    provider.on("system_init", (info: { sessionId: string; model: string }) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      session.activeModel = info.model;
      const resolved = this.modelInfo(session, info.model);
      this.postTurnPacket(session, {
        type: "state",
        data: { model: resolved },
      });
    });

    provider.on("agent_start", () => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      session.isStreaming = true;
      this.emitStatus({ isStreaming: true });
      this.postTurnPacket(session, { type: "agent_start" });
    });

    provider.on("message_chunk", (text: string) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      session.currentAssistantText += text;
      this.postTurnPacket(session, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: text },
      });
      this.bridge?.handleStreamingChunk(sessionId, text);
    });

    provider.on("message_end", (usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      this.postTurnPacket(session, {
        type: "message_end",
        message: {
          role: "assistant",
          ...(usage ? { usage } : {}),
        },
      });
    });

    provider.on("tool_call", (tool: { name: string; input: unknown; id: string }) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      this.postTurnPacket(session, {
        type: "tool_execution_start",
        toolCallId: tool.id,
        toolName: tool.name,
        args: tool.input,
      });
      const input = tool.input && typeof tool.input === "object" && !Array.isArray(tool.input)
        ? tool.input as Record<string, unknown> : {};
      this.bridge?.handleToolStart(sessionId, tool.id, tool.name, input);
    });

    provider.on("tool_result", (result: { id: string; content: string; isError: boolean }) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      this.postTurnPacket(session, {
        type: "tool_execution_end",
        toolCallId: result.id,
        isError: result.isError,
        result: { content: [{ type: "text", text: result.content }] },
      });
      this.bridge?.handleToolEnd(result.id, result.isError, 0);
    });

    provider.on("agent_end", (stats: { durationMs: number; costUsd?: number; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoningOutput?: number }; contextWindow?: number }) => {
      if (this.sessions.get(sessionId)?.provider !== provider) return;
      const session = this.getSession(sessionId);
      session.isStreaming = false;
      if (stats.costUsd !== undefined) {
        session.accumulatedCost += stats.costUsd;
      }
      this.emitStatus({ isStreaming: false, cost: session.accumulatedCost });

      if (stats.contextWindow) {
        this.postTurnPacket(session, {
          type: "session_stats",
          data: { contextWindow: stats.contextWindow },
        });
      }

      if (stats.usage || stats.costUsd !== undefined) {
        this.postTurnPacket(session, {
          type: "cost_update",
          runId: sessionId,
          turnCost: stats.costUsd ?? 0,
          cumulativeCost: session.accumulatedCost,
          tokens: {
            input: stats.usage?.input ?? 0,
            output: stats.usage?.output ?? 0,
            cacheRead: stats.usage?.cacheRead ?? 0,
            cacheWrite: stats.usage?.cacheWrite ?? 0,
            reasoningOutput: stats.usage?.reasoningOutput,
          },
        } satisfies Extract<ExtensionToWebviewMessage, { type: "cost_update" }>);
      }

      this.postTurnPacket(session, { type: "agent_end", durationMs: stats.durationMs, costUsd: stats.costUsd });
      this.bridge?.handleAgentEnd(sessionId);
      if (session.restore?.provider === provider) {
        session.restore.completed = true;
        if (!session.pendingPrompt) this.finishSessionRestore(session, true);
      }

      // Save assistant response to history
      if (session.currentAssistantText.trim()) {
        session.conversationMessages.push({
          role: "assistant",
          text: session.currentAssistantText,
          timestamp: Date.now(),
        });
        session.currentAssistantText = "";
        this.persistConversation(session).catch((err: unknown) => {
          console.error("[rokket] Failed to persist conversation:", err);
          void vscode.window.showWarningMessage("RokketWrapper: Failed to save conversation history.");
        });
      }
    });

    provider.on("error", (err: Error) => {
      const session = this.sessions.get(sessionId);
      if (session?.provider !== provider || session.providerFailed) return;
      // Codex.stop() cancels only the current process. Keep the instance and its thread ID.
      if (session.restore?.provider !== provider) {
        if (agentBackend !== "codex") session.provider = null;
        void provider.stop().catch(() => {});
      }
      this.reportProviderFailure(session, sessionId, err, "prompt");
    });
  }

  private async _doLaunchProvider(sessionId: string, cwd: string | undefined, isCurrent: () => boolean, restore?: RestoreState): Promise<boolean> {
    const session = this.getSession(sessionId);
    const workingDir = cwd || session.workingDir || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
    session.workingDir = workingDir;
    session.launchOnTelegram = false;
    session.providerFailed = false;
    this.postTurnPacket(session, { type: "process_status", status: "starting" });
    let provider: IAgentProvider | null = null;
    try {
      // Retract live cards from the previous process before starting fresh.
      session.workflowFsWatcher?.onProcessExit();
      session.workflowFsWatcher = null;
      if (session.provider) {
        const previous = session.provider;
        session.provider = null;
        this.finishCancelledTurn(session, sessionId);
        await previous.stop();
      }
      await this.loadModels(session);
      if (!isCurrent()) return false;
      if (this.requireModelChoice(session, session.webview)) {
        session.launchOnTelegram = true;
        return false;
      }
      const agentBackend = session.selectedBackend;
      const cliPaths = () => approvedCliPaths(vscode.workspace.getConfiguration("rokketWrapper"));
      provider = agentBackend === "codex" ? new CodexProvider(() => cliPaths().codex) : new ClaudeCodeProvider(cliPaths().claude);
      provider.model = cliModel(session.selectedModel);
      provider.effort = session.selectedEffort;
      this._bindProviderListeners(provider, sessionId, agentBackend);
      session.provider = provider;
      if (restore) restore.provider = provider;

      this.output.appendLine(`[${sessionId}] _doLaunchProvider: model=${provider.model ?? "null"} resolvedBackend=${agentBackend}`);
      await provider.start(workingDir);
      if (!isCurrent() || session.provider !== provider || session.providerFailed) return false;
      this.output.appendLine(`[${sessionId}] ${agentBackend} provider started in ${workingDir}`);
      this.markProviderRunning(session);
      this.postToWebview(session.webview, {
        type: "state",
        data: { telegramSyncActive: this.topicManager?.getTopicForSession(sessionId) !== undefined },
      } as any);

      // Live workflow visibility: tail the on-disk journal for Claude Code
      // `Workflow` fan-outs. Codex writes no Claude workflow journal, so gate it
      // off there. The watcher only needs the project cwd to derive the slug.
      if (agentBackend !== "codex") {
        const fsWatcher = new WorkflowFsWatcher(sessionId, workflowPostTarget(session), this.output, workingDir);
        session.workflowFsWatcher = fsWatcher;
        fsWatcher.start();
      }

      // If this window was opened by a Telegram /launch command, auto-enable
      // Telegram sync now that the agent is up so a topic appears for it.
      if (session.webview) {
        this.checkPendingTelegramLaunch(session.webview, sessionId).catch((err: unknown) => {
          this.output.appendLine(`[telegram-launch] Auto-sync check failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return true;
    } catch (err: unknown) {
      if (isCurrent() && session.provider === provider) {
        session.provider = null;
        void provider?.stop().catch(() => {});
        this.reportProviderFailure(session, sessionId, err, "start");
      }
      return false;
    }
  }

  // ----------------------------------------------------------------
  // Webview message handling
  // ----------------------------------------------------------------

  private setupWebviewMessageHandling(webview: vscode.Webview, sessionId: string): void {
    this.getSession(sessionId).webview = webview;
    const prev = this.getSession(sessionId).messageHandlerDisposable;
    if (prev) prev.dispose();

    const disposable = webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      if (this.sessions.get(sessionId)?.webview !== webview) return;
      await this.handleWebviewMessage(webview, sessionId, msg);
    });
    this.getSession(sessionId).messageHandlerDisposable = disposable;
  }

  private async handleWebviewMessage(webview: vscode.Webview, sessionId: string, msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case "ready": {
        this.postToWebview(webview, {
          type: "config",
          useCtrlEnterToSend: this.getUseCtrlEnter(),
          theme: this.getTheme(),
          extensionVersion: this.getExtensionVersion(),
        } as ExtensionToWebviewMessage);
        this.checkWhatsNew(webview).catch(() => {});
        const readySession = this.getSession(sessionId);
        // A reattached view must be able to interrupt even while catalog discovery is pending.
        if (readySession.restoreReady) this.postPromptBlock(readySession);
        const models = await this.loadModels(readySession);
        if (readySession.webview !== webview) break;
        this.postToWebview(webview, { type: "available_models", models });
        this.postToWebview(webview, {
          type: "state",
          data: {
            telegramSyncActive: this.topicManager?.getTopicForSession(sessionId) !== undefined,
            model: this.modelInfo(readySession),
            isStreaming: readySession.isStreaming,
            thinkingLevel: readySession.selectedEffort ?? "off",
            promptBlock: promptBlock(readySession),
            restoreActive: readySession.restore !== null,
          },
        });
        await this.sendVoiceConfig(webview);
        break;
      }

      case "launch": {
        if (this.getSession(sessionId).restore) break;
        const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
        await this.launchProvider(sessionId, cwd);
        break;
      }

      case "get_commands": {
        this.postToWebview(webview, { type: "commands", commands: CLAUDE_CODE_COMMANDS } as any);
        break;
      }

      case "prompt": {
        const text = typeof msg.text === "string" ? msg.text : typeof msg.message === "string" ? msg.message : "";
        const images = Array.isArray(msg.images) ? msg.images : undefined;
        if (!text.trim() && !images?.length) break;
        const session = this.getSession(sessionId);
        const promptId = typeof msg.promptId === "string" ? msg.promptId : undefined;
        const reason = promptBlock(session);
        if (reason) {
          this.rejectPrompt(session, reason, promptId);
          break;
        }
        await this.withPromptPreparation(sessionId, async (isCurrent, preparation) => {
          if (!session.selectionLoaded) await this.loadModels(session);
          if (!isCurrent() || session.webview !== webview) return;
          if (this.requireModelChoice(session, session.webview)) {
            session.launchOnTelegram = true;
            this.rejectPrompt(session, "model", promptId);
            return;
          }
          if (promptId !== undefined) {
            preparation.unadmittedPromptId = undefined;
            this.postToWebview(webview, { type: "prompt_accepted", promptId } satisfies ExtensionToWebviewMessage);
          }
          if ((session.launchPromise || !session.provider) && !await this.launchProvider(sessionId)) return;
          if (!isCurrent() || !session.provider) return;

          if (!session.conversationId) {
            session.conversationId = generateConversationId();
            session.conversationMessages = [];
            session.currentAssistantText = "";
          }
          session.conversationMessages.push({ role: "user", text, timestamp: Date.now() });
          session.lastUserMessage = text;
          await this.promptProvider(session, text, images);
        }, { local: { promptId } });
        break;
      }

      case "interrupt":
      case "abort": {
        await this.abortSession(this.getSession(sessionId), sessionId);
        break;
      }

      case "stop": {
        const session = this.getSession(sessionId);
        const wasPreparing = this.cancelPromptPreparation(session);
        session.deliveryEpoch = Symbol();
        session.launchOnTelegram = false;
        const provider = session.provider;
        session.provider = null;
        session.launchPromise = null;
        this.finishSessionRestore(session, false);
        this.finishCancelledTurn(session, sessionId, wasPreparing);
        const stoppedEpoch = session.deliveryEpoch;
        await provider?.stop();
        if (session.deliveryEpoch === stoppedEpoch && !session.pendingPrompt && !session.provider && !session.launchPromise) {
          this.postTurnPacket(session, { type: "process_status", status: "stopped" });
        }
        break;
      }

      case "telegram_sync_toggle":
        await this.handleTelegramSyncToggle(sessionId, webview);
        break;

      case "cancel_telegram_question":
        if (typeof msg.requestId === "string") {
          this.bridge?.cancelQuestion(msg.requestId);
        }
        break;

      case "start_recording":
      case "voice_start_recording":
        await this.handleStartRecording(webview);
        break;

      case "stop_recording":
      case "voice_stop_recording":
        await this.handleStopRecording(webview);
        break;

      case "cancel_recording":
        this.recorder.cancel();
        break;

      case "get_voice_config":
        await this.sendVoiceConfig(webview);
        break;

      case "set_voice_provider":
        if (typeof msg.provider === "string") await this.setVoiceProviderConfig(msg.provider);
        break;

      case "set_voice_api_key":
        if (typeof msg.provider === "string" && typeof msg.key === "string") {
          await this.setVoiceApiKeyConfig(msg.provider, msg.key);
        }
        break;

      case "set_voice_region":
        if (msg.regionType === "azure" && typeof msg.value === "string") {
          await this.setVoiceRegionConfig("azure", msg.value);
        }
        break;

      case "set_telegram_bot_token":
        if (typeof msg.token === "string" && msg.token.trim()) {
          await this.context.secrets.store("gsd.telegramBotToken", msg.token.trim());
        }
        break;

      case "set_telegram_owner_id":
        if (typeof msg.ownerId === "number" && Number.isFinite(msg.ownerId)) {
          await this.setTelegramOwnerIdConfig(Math.trunc(msg.ownerId));
        }
        break;

      case "launch_gsd": {
        const session = this.getSession(sessionId);
        if (session.provider && !session.launchPromise && !msg.cwd) {
          this.markProviderRunning(session);
          this.postToWebview(webview, { type: "state", data: { isStreaming: session.isStreaming } });
          break;
        }
        if (session.restore) break;
        const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
        await this.launchProvider(sessionId, cwd);
        break;
      }

      case "get_available_models": {
        const models = await this.loadModels(this.getSession(sessionId));
        this.postToWebview(webview, { type: "available_models", models });
        break;
      }

      case "set_model": {
        const session = this.getSession(sessionId);
        const rejectBusy = () => {
          if (!session.pendingPrompt && !session.isStreaming) return false;
          this.postToWebview(webview, { type: "state", data: { model: this.modelInfo(session) } });
          void vscode.window.showInformationMessage("Wait for this reply to finish before switching models.");
          return true;
        };
        if (rejectBusy()) break;
        const models = await this.loadModels(session);
        if (rejectBusy()) break;
        const selected = models.find(m => m.id === msg.modelId && m.provider === msg.provider);
        if (!selected) {
          this.postToWebview(webview, { type: "state", data: { model: this.modelInfo(session) } });
          break;
        }
        if (session.selectedBackend !== selected.agentBackend) {
          session.provider?.stop().catch(() => {});
          session.provider = null;
          session.launchOnTelegram = true;
          session.workflowFsWatcher?.dispose();
          session.workflowFsWatcher = null;
        }
        session.selectedModel = selected.id;
        if (session.modelChoiceRequired) session.launchOnTelegram = true;
        session.modelChoiceRequired = false;
        session.selectedBackend = selected.agentBackend;
        session.activeModel = null;
        session.selectedEffort = validEffort(selected, session.selectedEffort);
        if (session.provider) {
          session.provider.model = cliModel(selected.id);
          session.provider.effort = session.selectedEffort;
        }
        const thinkingLevel = session.selectedEffort ?? "off";
        void this.context.globalState.update(RokketWrapperWebviewProvider.LAST_MODEL_SELECTION_KEY,
          { id: selected.id, backend: selected.agentBackend });
        void this.context.globalState.update(RokketWrapperWebviewProvider.LAST_MODEL_KEY, selected.id);
        void this.context.globalState.update(RokketWrapperWebviewProvider.LAST_THINKING_KEY, thinkingLevel);
        this.postToWebview(webview, { type: "state", data: { model: selected, thinkingLevel, promptBlock: promptBlock(session) } });
        break;
      }

      case "set_thinking_level":
      case "cycle_thinking_level": {
        const session = this.getSession(sessionId);
        await this.loadModels(session);
        const model = this.modelInfo(session);
        const levels = [null, ...(model?.effortLevels ?? [])];
        const requested = msg.type === "cycle_thinking_level"
          ? levels[(levels.indexOf(session.selectedEffort) + 1) % levels.length] : msg.level;
        session.selectedEffort = validEffort(model ?? undefined, requested);
        if (session.provider) session.provider.effort = session.selectedEffort;
        const level = session.selectedEffort ?? "off";
        void this.context.globalState.update(RokketWrapperWebviewProvider.LAST_THINKING_KEY, level);
        this.postToWebview(webview, { type: "thinking_level_changed", level });
        break;
      }

      case "new_conversation": {
        const session = this.getSession(sessionId);
        const hadRestore = session.restoreReady !== undefined;
        session.pendingPrompt = null;
        finishRestore(session, false);
        session.restoreReady = undefined;
        session.deliveryEpoch = Symbol();
        const previous = session.provider;
        const wasLaunching = session.launchPromise !== null;
        session.launchOnTelegram ||= previous !== null || wasLaunching || hadRestore;
        // Detach before resetting so an old provider cannot publish with the new epoch.
        session.provider = null;
        session.launchPromise = null;
        previous?.resetSession();
        this.finishCancelledTurn(session, sessionId);
        session.costEpoch = typeof msg.costEpoch === "string" ? msg.costEpoch : undefined;
        this.resetConversationCost(session);
        if (wasLaunching || hadRestore) this.markProviderRunning(session);
        if (hadRestore) this.postPromptBlock(session);
        session.conversationId = null;
        session.conversationMessages = [];
        // Retract prior cards and advance the admission watermark so a previous
        // conversation's journals can't re-surface as fresh runs.
        session.workflowFsWatcher?.onNewConversation();
        break;
      }

      case "get_session_list": {
        const sessions = this.history.list();
        this.postToWebview(webview, { type: "session_list", sessions } as any);
        break;
      }

      case "switch_session": {
        const targetId = typeof msg.path === "string" ? msg.path : "";
        if (!targetId) break;
        const record = this.history.get(targetId);
        if (!record) {
          this.postToWebview(webview, { type: "session_list_error", message: "Session not found" } as any);
          break;
        }

        const session = this.getSession(sessionId);
        await this.withPromptPreparation(sessionId, async isCurrent => {
          if (!session.selectionLoaded) await this.loadModels(session);
          if (!isCurrent()) return;
          if (this.requireModelChoice(session, session.webview)) {
            finishRestore(session, false);
            session.restoreReady = undefined;
            this.postPromptBlock(session);
            return;
          }
          if (session.launchPromise) await session.launchPromise;
          if (!isCurrent()) return;
          const previous = session.provider;
          if (previous) {
            session.provider = null;
            this.finishCancelledTurn(session, sessionId);
            await previous.stop();
            if (!isCurrent()) return;
          }

          session.conversationId = record.id;
          session.conversationMessages = [...record.messages];
          this.resetConversationCost(session);
          this.postToWebview(session.webview, {
            type: "session_switched",
            state: {
              model: this.modelInfo(session),
              isStreaming: false,
              isCompacting: false,
              sessionId: record.id,
              sessionName: record.title,
              messageCount: record.messages.length,
              autoCompactionEnabled: false,
              thinkingLevel: session.selectedEffort ?? "off",
              sessionFile: null,
              promptBlock: "restore",
              restoreActive: true,
            },
            messages: record.messages.map(m => ({ role: m.role, content: m.text, timestamp: m.timestamp })),
          });

          if (session.restore && await this.launchProvider(sessionId, undefined, session.restore) && isCurrent()) {
            await this.promptProvider(session, this.history.buildSummaryPrompt(record));
          }
        }, { replacingConversation: true });
        break;
      }

      case "delete_session": {
        const deleteId = typeof msg.path === "string" ? msg.path : "";
        if (deleteId) {
          await this.history.delete(deleteId);
          const session = this.getSession(sessionId);
          if (session.conversationId === deleteId) {
            const abort = session.restore ? this.abortSession(session, sessionId) : undefined;
            session.deliveryEpoch = Symbol();
            session.conversationId = null;
            session.conversationMessages = [];
            await abort;
          }
        }
        break;
      }

      case "rename_session": {
        const newName = typeof msg.name === "string" ? msg.name : "";
        const session = this.getSession(sessionId);
        if (newName && session.conversationId) {
          await this.history.rename(session.conversationId, newName);
        }
        break;
      }

      case "get_session_stats":
        break;

      case "update_install": {
        const downloadUrl = typeof msg.downloadUrl === "string" ? msg.downloadUrl : "";
        if (downloadUrl) {
          await downloadAndInstallUpdate(downloadUrl, this.context);
        }
        break;
      }

      case "update_dismiss": {
        const dismissVersion = typeof msg.version === "string" ? msg.version : "";
        if (dismissVersion) {
          await dismissUpdateVersion(dismissVersion, this.context);
        }
        break;
      }

      case "cleanup_temp":
        this.cleanupTempFiles();
        break;

      case "open_url": {
        const rawUrl = (msg as { url?: string }).url ?? "";
        let parsed: URL;
        try { parsed = new URL(rawUrl); } catch { break; }
        if (["https:", "http:", "mailto:"].includes(parsed.protocol)) {
          void vscode.env.openExternal(vscode.Uri.parse(rawUrl));
        }
        break;
      }

      default:
        this.output.appendLine(`[${sessionId}] Unknown webview message type: ${msg.type}`);
    }
  }

  // ----------------------------------------------------------------
  // Utility
  // ----------------------------------------------------------------

  private async persistConversation(session: SessionState): Promise<void> {
    if (!session.conversationId || session.conversationMessages.length === 0) return;
    const firstUserMsg = session.conversationMessages.find(m => m.role === "user");
    const title = firstUserMsg
      ? (firstUserMsg.text.length > 80 ? firstUserMsg.text.slice(0, 80) + "..." : firstUserMsg.text)
      : "Untitled";
    const record: ConversationRecord = {
      id: session.conversationId,
      title,
      model: session.activeModel,
      messages: session.conversationMessages,
      created: session.conversationMessages[0]?.timestamp ?? Date.now(),
      modified: Date.now(),
    };
    await this.history.save(record);
  }

  private postTurnPacket(session: SessionState, message: Record<string, unknown> & { type: ExtensionToWebviewMessage["type"] }): void {
    this.postToWebview(session.webview, session.costEpoch === undefined ? message : { ...message, costEpoch: session.costEpoch });
  }

  private postToWebview(webview: vscode.Webview | null, message: ExtensionToWebviewMessage | Record<string, unknown>): void {
    webview?.postMessage(message);
  }

  public broadcast(message: ExtensionToWebviewMessage): boolean {
    return this.broadcastToAll(message);
  }

  private broadcastToAll(message: ExtensionToWebviewMessage): boolean {
    let delivered = false;
    if (this.webviewView) { this.webviewView.webview.postMessage(message); delivered = true; }
    for (const [, session] of this.sessions) {
      if (session.panel) { session.panel.webview.postMessage(message); delivered = true; }
    }
    return delivered;
  }

  private getUseCtrlEnter(): boolean {
    return vscode.workspace.getConfiguration("rokketWrapper").get<boolean>("useCtrlEnterToSend", false);
  }

  private getTheme(): string {
    return vscode.workspace.getConfiguration("rokketWrapper").get<string>("theme", "forge");
  }

  private getExtensionVersion(): string {
    if (this.resolvedExtensionVersion !== null) return this.resolvedExtensionVersion;

    const candidates = [
      this.context.extension?.packageJSON?.version,
      this.context.extension?.id
        ? vscode.extensions.getExtension(this.context.extension.id)?.packageJSON?.version
        : undefined,
      vscode.extensions.getExtension("rokketek.rokketek-wrapper")?.packageJSON?.version,
      vscode.extensions.getExtension("rokketek.rokket-wrapper")?.packageJSON?.version,
      this.readPackageJsonVersion(),
    ];

    const version = candidates.find((candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim().length > 0
    );
    this.resolvedExtensionVersion = version ?? "";
    return this.resolvedExtensionVersion;
  }

  private readPackageJsonVersion(): string | undefined {
    try {
      const packagePath = path.join(this.extensionUri.fsPath, "package.json");
      const raw = fs.readFileSync(packagePath, "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      return typeof parsed.version === "string" ? parsed.version : undefined;
    } catch {
      return undefined;
    }
  }

  private broadcastConfig(): boolean {
    return this.broadcastToAll({
      type: "config",
      useCtrlEnterToSend: this.getUseCtrlEnter(),
      theme: this.getTheme(),
      extensionVersion: this.getExtensionVersion(),
    } as ExtensionToWebviewMessage);
  }

  private static readonly LAST_VERSION_KEY = "rokketWrapper.lastSeenVersion";
  private static readonly LAST_MODEL_KEY = "rokketWrapper.lastModel";
  private static readonly LAST_MODEL_SELECTION_KEY = "rokketWrapper.lastModelSelection";
  private static readonly LAST_THINKING_KEY = "rokketWrapper.lastThinkingLevel";

  private async checkWhatsNew(webview: vscode.Webview): Promise<void> {
    const currentVersion = this.getExtensionVersion();
    if (!currentVersion) return;
    const lastVersion = this.context.globalState.get<string>(RokketWrapperWebviewProvider.LAST_VERSION_KEY);
    await this.context.globalState.update(RokketWrapperWebviewProvider.LAST_VERSION_KEY, currentVersion);
    if (lastVersion === currentVersion) return;
    this.postToWebview(webview, { type: "whats_new", version: currentVersion, notes: "" } as ExtensionToWebviewMessage);
  }

  private ensureTempDir(): string {
    if (!this.tempDir) {
      this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokket-wrapper-attach-"));
      this.output.appendLine(`Temp dir created: ${this.tempDir}`);
    }
    return this.tempDir;
  }

  private cleanupTempFiles(): void {
    if (this.tempDir) {
      try { fs.rmSync(this.tempDir, { recursive: true, force: true }); }
      catch { /* best effort */ }
      this.tempDir = null;
    }
  }

  async disposeAsync(): Promise<void> {
    this.sidebarViewDisposable?.dispose();
    this.sidebarViewDisposable = undefined;
    this.webviewView = undefined;
    this.bridge?.stopPolling();
    if (this.topicManager) {
      try {
        await Promise.race([
          this.topicManager.disposeAll(),
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error("disposeAll timed out")), 4000)),
        ]);
      } catch (err) {
        this.output.appendLine(`[telegram-sync] dispose error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const [, session] of this.sessions) {
      cleanupSessionState(session);
      if (session.panel) session.panel.dispose();
    }
    this.sessions.clear();
    this.output.dispose();
    this.cleanupTempFiles();
  }

  dispose(): void {
    this.disposeAsync().catch((err: unknown) =>
      console.error(`[rokket-wrapper] dispose error: ${err instanceof Error ? err.message : String(err)}`)
    );
  }
}
