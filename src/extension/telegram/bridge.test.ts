import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelegramBridge } from "./bridge";
import type { TelegramApi, TelegramMessage, TelegramUpdate } from "./api";
import type { TopicManager, TopicManagerLogger } from "./topicManager";
import type { BridgeClient, BridgeSessionState } from "./bridge";
import { PollerCoordinator } from "./poller-coordinator";
import * as fs from "fs";

vi.mock("fs", () => {
  const promises = { readdir: vi.fn().mockRejectedValue(new Error("ENOENT")) };
  return {
    existsSync: vi.fn().mockReturnValue(false),
    readdirSync: vi.fn().mockReturnValue([]),
    promises,
    default: {
      existsSync: vi.fn().mockReturnValue(false),
      readdirSync: vi.fn().mockReturnValue([]),
      promises,
    },
  };
});

function createMockApi(updates: TelegramUpdate[] = []): TelegramApi {
  let callCount = 0;
  return {
    getUpdates: vi.fn().mockImplementation(() => {
      callCount++;
      return Promise.resolve(callCount === 1 ? updates : []);
    }),
    sendMessage: vi.fn().mockResolvedValue({ message_id: 1, chat: { id: 1, type: "supergroup" } }),
    editMessageText: vi.fn().mockResolvedValue({ message_id: 1, chat: { id: 1, type: "supergroup" } }),
    sendChatAction: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    getFile: vi.fn().mockResolvedValue({ file_id: "fid", file_unique_id: "u", file_path: "photos/file_0.jpg" }),
    downloadFile: vi.fn().mockResolvedValue({ base64: "aW1hZ2VkYXRh", mimeType: "image/jpeg" }),
    downloadFileBuffer: vi.fn().mockResolvedValue(Buffer.from("offline audio")),
  } as unknown as TelegramApi;
}

function createMockTopicManager(
  topicToSession: Map<number, string> = new Map(),
  sessionToTopic: Map<string, number> = new Map(),
): TopicManager {
  return {
    getSessionForTopic: vi.fn().mockImplementation((threadId: number) =>
      topicToSession.get(threadId),
    ),
    getTopicForSession: vi.fn().mockImplementation((sessionId: string) =>
      sessionToTopic.get(sessionId),
    ),
  } as unknown as TopicManager;
}

function createMockClient(): BridgeClient {
  return {
    abort: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn().mockResolvedValue(undefined),
  };
}

function deferMessage() {
  type Message = Awaited<ReturnType<TelegramApi["sendMessage"]>>;
  let resolve!: (message: Message) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Message>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function createLogger(): TopicManagerLogger {
  return { info: vi.fn(), warn: vi.fn() };
}

const CHAT_ID = -100123;
const BOT_TOKEN = "123:ABC";

describe("TelegramBridge", () => {
  let api: ReturnType<typeof createMockApi>;
  let topicManager: ReturnType<typeof createMockTopicManager>;
  let logger: ReturnType<typeof createLogger>;
  let sessions: Map<string, BridgeSessionState>;
  let bridge: TelegramBridge;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    bridge?.stopPolling();
    bridge?.clearStreamingState();
    vi.useRealTimers();
  });

  function setup(
    updates: TelegramUpdate[] = [],
    topicToSession = new Map<number, string>(),
    sessionToTopic = new Map<string, number>(),
    sessionMap = new Map<string, BridgeSessionState>(),
    transcribeVoice?: (audio: Buffer) => Promise<string>,
  ) {
    api = createMockApi(updates);
    topicManager = createMockTopicManager(topicToSession, sessionToTopic);
    logger = createLogger();
    sessions = sessionMap;
    bridge = new TelegramBridge(
      api,
      topicManager as unknown as TopicManager,
      (id) => sessions.get(id),
      logger,
      BOT_TOKEN,
      CHAT_ID,
      transcribeVoice,
    );
    // Inbound fixtures use sender id 99; set it as the owner so the owner gate
    // passes and tests exercise the routing paths. Gate-specific tests below
    // override the owner (or clear it) to assert the gated behavior.
    bridge.setOwnerId(99);
  }

  describe("polling", () => {
    it("calls getUpdates and schedules next poll", async () => {
      setup();
      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.getUpdates).toHaveBeenCalledWith(undefined);

      await vi.advanceTimersByTimeAsync(2000);
      expect(api.getUpdates).toHaveBeenCalledTimes(2);
    });

    it("tracks offset from last update_id + 1", async () => {
      setup([{ update_id: 42, message: { message_id: 1, chat: { id: 1, type: "g" } } }]);
      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.getUpdates).toHaveBeenLastCalledWith(43);
    });

    it("stopPolling prevents further polls", async () => {
      setup();
      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0);
      bridge.stopPolling();
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.getUpdates).toHaveBeenCalledTimes(1);
    });
  });

  describe("full disposal", () => {
    function linkedUpdate(message: Partial<TelegramMessage>): TelegramUpdate {
      return { update_id: 1, message: {
        message_id: 1, message_thread_id: 200, chat: { id: CHAT_ID, type: "supergroup" },
        from: { id: 99, is_bot: false, first_name: "User" }, ...message,
      } };
    }

    it.each(["finishes normally", "resolves during shutdown", "rejects during shutdown"])("handles voice transcription that %s", async outcome => {
      let finish!: (text: string) => void;
      let fail!: (error: Error) => void;
      const transcript = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
      const transcribe = vi.fn(() => transcript);
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]), transcribe);
      const delivery = bridge._testInjectUpdates([linkedUpdate({ voice: { file_id: "voice", file_unique_id: "v", duration: 1 } })]);
      await vi.advanceTimersByTimeAsync(0);
      expect(transcribe).toHaveBeenCalledWith(Buffer.from("offline audio"));
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      if (outcome !== "finishes normally") bridge.dispose();
      if (outcome === "rejects during shutdown") fail(new Error("offline transcription failure"));
      else finish("Voice transcript");
      await delivery;
      if (outcome === "finishes normally") {
        expect(client.prompt).toHaveBeenCalledExactlyOnceWith("Voice transcript", undefined);
        expect(api.editMessageText).toHaveBeenCalledTimes(1);
        expect(api.sendChatAction).toHaveBeenCalledTimes(1);
      } else {
        expect.soft(client.prompt).not.toHaveBeenCalled();
        expect.soft(api.editMessageText).not.toHaveBeenCalled();
        expect.soft(api.sendChatAction).not.toHaveBeenCalled();
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels queued delivery timers without waiting for a client or restore", async () => {
      let finishRestore!: (ok: boolean) => void;
      const restoreReady = new Promise<boolean>(resolve => { finishRestore = resolve; });
      const client = createMockClient();
      setup([], new Map([[200, "s1"], [201, "s2"]]), new Map(), new Map<string, BridgeSessionState>([
        ["s1", { client: null, isStreaming: false }],
        ["s2", { client, isStreaming: false, restoreReady }],
      ]));
      const delivery = bridge._testInjectUpdates([linkedUpdate({ text: "Wait for client" }),
        linkedUpdate({ text: "Wait for restore", message_thread_id: 201 })]);
      expect(vi.getTimerCount()).toBe(2);
      bridge.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(vi.getTimerCount()).toBe(0);
      finishRestore(true);
      await vi.runAllTimersAsync();
      await delivery;
      expect(client.prompt).not.toHaveBeenCalled();
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("ignores a restart button whose acknowledgement completes after disposal", async () => {
      setup([], new Map([[200, "s1"]]));
      const restart = vi.fn().mockResolvedValue(true);
      bridge.setOnRestartRequest(restart);
      let ack!: (value: boolean) => void;
      vi.mocked(api.answerCallbackQuery).mockReturnValueOnce(new Promise(resolve => { ack = resolve; }));
      const delivery = bridge._testInjectUpdates([{ update_id: 1, callback_query: {
        id: "restart", data: "restart:s1", from: { id: 99, is_bot: false, first_name: "User" },
        message: linkedUpdate({}).message,
      } }]);
      expect(api.answerCallbackQuery).toHaveBeenCalledTimes(1);
      bridge.dispose();
      ack(true);
      await delivery;
      expect.soft(restart).not.toHaveBeenCalled();
      expect.soft(api.sendMessage).not.toHaveBeenCalled();
      expect(api.editMessageText).not.toHaveBeenCalled();
    });

    it("does not launch when its status send completes after disposal", async () => {
      setup();
      const launch = vi.fn().mockResolvedValue(undefined);
      bridge.setOnLaunchRequest(launch);
      const status = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(status.promise);
      const delivery = bridge._testInjectUpdates([linkedUpdate({ text: "/launch project", message_thread_id: undefined })]);
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      bridge.dispose();
      status.resolve({ message_id: 1, chat: { id: CHAT_ID, type: "supergroup" } });
      await delivery;
      expect.soft(launch).not.toHaveBeenCalled();
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("clears a tool timer and drops a deferred edit when its status arrives after disposal", async () => {
      setup([], new Map(), new Map([["s1", 200]]));
      const status = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(status.promise);
      bridge.handleToolStart("s1", "tool", "Read", {});
      bridge.handleToolEnd("tool", false);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      bridge.dispose();
      expect.soft(vi.getTimerCount()).toBe(0);
      status.resolve({ message_id: 1, chat: { id: CHAT_ID, type: "supergroup" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(api.editMessageText).not.toHaveBeenCalled();
    });

    it("allows ordinary stop and restart with a fresh coordinator but never restarts after disposal", async () => {
      setup([], new Map([[200, "s1"]]));
      const client = createMockClient();
      sessions.set("s1", { client, isStreaming: false });
      const start = vi.spyOn(PollerCoordinator.prototype, "start").mockResolvedValue(undefined);
      const receive = vi.spyOn(PollerCoordinator.prototype, "setOnUpdates");
      try {
        bridge.startPolling();
        bridge.stopPolling();
        bridge.startPolling();
        expect(start).toHaveBeenCalledTimes(2);
        expect(start.mock.instances[0]).not.toBe(start.mock.instances[1]);
        receive.mock.calls[1][0]([linkedUpdate({ text: "After ordinary restart" })]);
        await bridge.waitForAllDeliveries();
        expect(client.prompt).toHaveBeenCalledExactlyOnceWith("After ordinary restart", undefined);
        bridge.dispose();
        receive.mock.calls[1][0]([linkedUpdate({ text: "After full disposal" })]);
        bridge.startPolling();
        await bridge.waitForAllDeliveries();
        expect(client.prompt).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledTimes(2);
      } finally {
        start.mockRestore();
        receive.mockRestore();
      }
    });
  });

  describe("queued conversation restores", () => {
    function queueDuringRestore() {
      let finishRestore!: (restored: boolean) => void;
      const restoreReady = new Promise<boolean>(resolve => { finishRestore = resolve; });
      const client = createMockClient();
      const conversation = Symbol();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, conversation, isStreaming: false, restoreReady }]]));
      const delivery = bridge._testInjectUpdates(["first", "second"].map((text, i) => ({
        update_id: i + 1,
        message: {
          message_id: i + 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text,
          message_thread_id: 200,
        },
      })));
      return { client, conversation, delivery, finishRestore };
    }

    it("delivers the second message when restore beat the deadline but the first delivery did not", async () => {
      const { client, conversation, delivery, finishRestore } = queueDuringRestore();
      const prompt = vi.mocked(client.prompt);
      prompt.mockImplementationOnce(() => new Promise<void>(resolve => { setTimeout(resolve, 2_000); }));

      await vi.advanceTimersByTimeAsync(119_000);
      expect(prompt).not.toHaveBeenCalled();
      sessions.set("s1", { client, conversation, isStreaming: false });
      finishRestore(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prompt.mock.calls).toEqual([["first", undefined]]);
      await vi.advanceTimersByTimeAsync(1_000);
      await delivery;

      expect(prompt.mock.calls).toEqual([["first", undefined], ["second", undefined]]);
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it.each(["success", "cancel", "wait timeout", "replacement"] as const)("keeps a restored Telegram turn until %s", async outcome => {
      const { client, conversation, delivery, finishRestore } = queueDuringRestore();
      const restored = { client, conversation, isStreaming: false };
      vi.mocked(client.prompt).mockImplementationOnce(() => {
        restored.isStreaming = true;
        return new Promise<void>(resolve => { setTimeout(resolve, 2_000); });
      });

      await vi.advanceTimersByTimeAsync(119_000);
      sessions.set("s1", restored);
      finishRestore(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(client.prompt).toHaveBeenCalledExactlyOnceWith("first", undefined);
      expect(client.abort).not.toHaveBeenCalled();

      const replacement = createMockClient();
      if (outcome === "replacement") {
        sessions.set("s1", { client: replacement, conversation: Symbol(), isStreaming: false });
        bridge.clearStreamingState("s1");
      } else if (outcome === "wait timeout") {
        await vi.advanceTimersByTimeAsync(120_000);
        expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith(
          CHAT_ID, expect.stringContaining("reply is still running"), { message_thread_id: 200 },
        );
      } else {
        restored.isStreaming = false;
        if (outcome === "success") bridge.handleAgentEnd("s1");
        else bridge.clearStreamingState("s1");
      }
      await delivery;
      expect(client.abort).not.toHaveBeenCalled();
      expect(replacement.prompt).not.toHaveBeenCalled();
      if (outcome === "success" || outcome === "cancel") {
        expect(vi.mocked(client.prompt).mock.calls).toEqual([["first", undefined], ["second", undefined]]);
      } else {
        expect(client.prompt).toHaveBeenCalledTimes(1);
      }
    });

    it("rejects both queued messages after the restore deadline even if the restore later succeeds", async () => {
      const { client, conversation, delivery, finishRestore } = queueDuringRestore();
      await vi.advanceTimersByTimeAsync(119_999);
      expect(api.sendMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await delivery;

      expect(api.sendMessage).toHaveBeenCalledTimes(2);
      expect(api.sendMessage).toHaveBeenNthCalledWith(1, CHAT_ID, expect.stringContaining("still being restored"), { message_thread_id: 200 });
      expect(api.sendMessage).toHaveBeenNthCalledWith(2, CHAT_ID, expect.stringContaining("still being restored"), { message_thread_id: 200 });
      sessions.set("s1", { client, conversation, isStreaming: false });
      finishRestore(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.prompt).not.toHaveBeenCalled();
    });

    it.each(["failed", "changed"] as const)("drops both queued messages when the restore %s", async outcome => {
      const { client, delivery, finishRestore } = queueDuringRestore();
      await vi.advanceTimersByTimeAsync(0);
      const replacement = createMockClient();
      if (outcome === "changed") sessions.set("s1", { client: replacement, conversation: Symbol(), isStreaming: false });
      finishRestore(outcome === "changed");
      await delivery;

      expect(client.prompt).not.toHaveBeenCalled();
      expect(replacement.prompt).not.toHaveBeenCalled();
      const reason = outcome === "changed" ? "the conversation changed" : "the conversation restore did not finish";
      expect(vi.mocked(api.sendMessage).mock.calls).toEqual([
        [CHAT_ID, expect.stringContaining(reason), { message_thread_id: 200 }],
        [CHAT_ID, expect.stringContaining(reason), { message_thread_id: 200 }],
      ]);
    });
  });

  describe("inbound routing", () => {
    it("routes text message to correct session", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hello",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("hello", undefined);
    });

    it("routes slash command to session", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "/gsd status",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("/gsd status", undefined);
    });

    it("aborts before prompting when session is streaming", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: true }]]));
      const injectPromise = bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hi",
          message_thread_id: 200,
        },
      }]);
      // Advance past the 800ms settle delay after abort
      await vi.advanceTimersByTimeAsync(1000);
      await injectPromise;
      expect(client.abort).toHaveBeenCalled();
      expect(client.prompt).toHaveBeenCalledWith("hi", undefined);
    });

    it("skips bot messages", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: true, first_name: "Bot" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "bot msg",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).not.toHaveBeenCalled();
    });

    it("skips /telegram commands", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "/telegram setup",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).not.toHaveBeenCalled();
    });

    it("skips updates without message", async () => {
      setup();
      await bridge._testInjectUpdates([{ update_id: 1 }]);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("without message"),
      );
    });

    it("skips messages without text or photo", async () => {
      setup();
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: { message_id: 1, chat: { id: 1, type: "g" }, message_thread_id: 200 },
      }]);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("without text, photo, or voice"),
      );
    });

    it("General topic with no general session sends a hint and does not prompt", async () => {
      const client = createMockClient();
      setup([], new Map(), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hi there",
          // no message_thread_id → General topic
        },
      }]);
      expect(client.prompt).not.toHaveBeenCalled();
      // Hint is sent to the chat with no message_thread_id (General topic)
      const hintCall = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[1] === "string" && c[1].includes("No session is linked to General"),
      );
      expect(hintCall).toBeDefined();
      expect(hintCall![2]).not.toHaveProperty("message_thread_id");
    });

    it("routes a General topic message to the general session and omits message_thread_id", async () => {
      const client = createMockClient();
      setup([], new Map(), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setGeneralSession("s1");
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hello general",
          // no message_thread_id → General topic
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("hello general", undefined);
      // Typing indicator for a General message must not carry a message_thread_id
      const typingCall = (api.sendChatAction as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(typingCall).toBeDefined();
      expect(typingCall![2]).not.toHaveProperty("message_thread_id");
    });

    it("getGeneralSessionId reflects setGeneralSession", () => {
      setup();
      expect(bridge.getGeneralSessionId()).toBeNull();
      bridge.setGeneralSession("sX");
      expect(bridge.getGeneralSessionId()).toBe("sX");
      bridge.setGeneralSession(null);
      expect(bridge.getGeneralSessionId()).toBeNull();
    });

    it("General-topic question flow omits message_thread_id on send and on the answered edit", async () => {
      // Drive a real General delivery so the active response thread is null,
      // and have the prompt fire a question mid-turn (fire-and-forget).
      const client: BridgeClient = {
        abort: vi.fn().mockResolvedValue(undefined),
        prompt: vi.fn().mockImplementation(async () => {
          // Not awaited: the answer arrives later via a callback_query update.
          void bridge.sendQuestion("s1", "req1", "Pick one", ["A", "B"]);
        }),
      };
      setup([], new Map(), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setGeneralSession("s1");

      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "decide for me",
          // no message_thread_id → General topic
        },
      }]);

      // The question prompt is sent to General with no message_thread_id.
      const questionCall = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[1] === "string" && c[1].includes("❓ Pick one"),
      );
      expect(questionCall).toBeDefined();
      expect(questionCall![2]).not.toHaveProperty("message_thread_id");

      // Flush the fire-and-forget sendQuestion microtasks so the pending question is registered.
      await vi.advanceTimersByTimeAsync(0);

      // Answer it via a callback_query — the "Answered" edit must also omit the thread id.
      await bridge._testInjectUpdates([{
        update_id: 2,
        callback_query: {
          id: "cbq1",
          from: { id: 99, is_bot: false, first_name: "User" },
          data: "q:req1:0",
        },
      } as unknown as TelegramUpdate]);

      const answeredEdit = (api.editMessageText as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[2] === "string" && c[2].includes("Answered: A"),
      );
      expect(answeredEdit).toBeDefined();
      expect(answeredEdit![3]).not.toHaveProperty("message_thread_id");
    });

    it("restart button in General routes to the leader and omits message_thread_id", async () => {
      const onRestart = vi.fn().mockResolvedValue(true);
      setup([], new Map(), new Map(), new Map([["s1", { client: createMockClient(), isStreaming: false }]]));
      bridge.setGeneralSession("s1");
      bridge.setOnRestartRequest(onRestart);

      // Tap the restart button when no Telegram turn is active.
      await bridge._testInjectUpdates([{
        update_id: 1,
        callback_query: {
          id: "cbq1",
          from: { id: 99, is_bot: false, first_name: "User" },
          data: "restart:s1",
        },
      } as unknown as TelegramUpdate]);

      // Restart must actually fire for the General leader…
      expect(onRestart).toHaveBeenCalledWith("s1");
      // …and the status message must go to General with no message_thread_id.
      const restartingCall = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[1] === "string" && c[1].includes("Restarting"),
      );
      expect(restartingCall).toBeDefined();
      expect(restartingCall![2] ?? {}).not.toHaveProperty("message_thread_id");
    });

    it("owner gate drops a callback (restart) from a non-owner sender", async () => {
      const onRestart = vi.fn().mockResolvedValue(true);
      setup([], new Map(), new Map(), new Map([["s1", { client: createMockClient(), isStreaming: false }]]));
      bridge.setGeneralSession("s1");
      bridge.setOnRestartRequest(onRestart);
      bridge.setOwnerId(99); // owner is 99; the tap below comes from someone else

      await bridge._testInjectUpdates([{
        update_id: 1,
        callback_query: {
          id: "cbq1",
          from: { id: 12345, is_bot: false, first_name: "Intruder" },
          data: "restart:s1",
        },
      } as unknown as TelegramUpdate]);

      // Side-effectful action must not fire for a non-owner…
      expect(onRestart).not.toHaveBeenCalled();
      // …and the callback is dismissed with a "Not authorized" ack.
      expect(api.answerCallbackQuery).toHaveBeenCalledWith("cbq1", "Not authorized");
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("Callback denied"),
      );
    });

    it("/whoami replies with the sender id and bypasses the owner gate", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setOwnerId(null); // no owner configured — /whoami must still work
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 4242, is_bot: false, first_name: "User", username: "neo" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "/whoami",
          message_thread_id: 200,
        },
      }]);
      const whoamiCall = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[1] === "string" && c[1].includes("Your Telegram user ID"),
      );
      expect(whoamiCall).toBeDefined();
      expect(whoamiCall![1]).toContain("4242");
      expect(whoamiCall![1]).toContain("@neo");
      expect(client.prompt).not.toHaveBeenCalled();
    });

    it("owner gate is opt-in — routes normally when no owner is configured", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setOwnerId(null); // no owner configured — bot stays open
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hello",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalled();
      // No gate hint when the gate is disabled.
      const hint = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
        (c) => typeof c[1] === "string" && c[1].includes("No owner ID configured"),
      );
      expect(hint).toBeUndefined();
    });

    it("owner gate silently drops a message from a non-owner sender", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setOwnerId(12345); // owner is someone else
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "Intruder" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hello",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).not.toHaveBeenCalled();
      // No "not authorized" reply on mismatch — silent drop, only a log line.
      const anyReply = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(anyReply).toBe(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("is not owner"),
      );
    });

    it("skips when no session for topic", async () => {
      setup([], new Map());
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hi",
          message_thread_id: 999,
        },
      }]);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("No session for topic"),
      );
    });

    it("skips when session has no client", async () => {
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client: null, isStreaming: false }]]));
      const injectPromise = bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hi",
          message_thread_id: 200,
        },
      }]);
      // Exponential backoff: attempts 0-4 with delays 2000, 4000, 8000, 16000, 16000 + random(0-500)
      // Total max ~48500ms; advance 60000ms to ensure all retries complete
      await vi.advanceTimersByTimeAsync(60000);
      await injectPromise;
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("unavailable for s1"),
      );
    });
  });

  describe("handleAssistantMessage", () => {
    it("sends message to correct topic", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.setStreamingGranularity("off");
      await bridge.handleAssistantMessage("s1", "response text");
      expect(api.sendMessage).toHaveBeenCalledWith(CHAT_ID, "response text", {
        message_thread_id: 300,
        parse_mode: "HTML",
      });
    });

    it("does nothing when no topic for session", async () => {
      setup();
      bridge.setStreamingGranularity("off");
      await bridge.handleAssistantMessage("s1", "text");
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("does nothing in throttled streaming mode (default)", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      await bridge.handleAssistantMessage("s1", "text");
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("logs error but does not throw on sendMessage failure", async () => {
      api = {
        getUpdates: vi.fn().mockResolvedValue([]),
        sendMessage: vi.fn().mockRejectedValue(new Error("network error")),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager(new Map(), new Map([["s1", 300]]));
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api,
        topicManager as unknown as TopicManager,
        (id) => sessions.get(id),
        logger,
        BOT_TOKEN,
        CHAT_ID,
      );
      bridge.setStreamingGranularity("off");
      await bridge.handleAssistantMessage("s1", "text");
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("sendMessage error"),
      );
    });
  });

  describe("terminal Telegram replies", () => {
    const retryNotice = "The reply failed. Please retry your message.";
    const chat = { id: CHAT_ID, type: "supergroup" };
    const inbound = (text: string, id: number, threadId?: number): TelegramUpdate => ({
      update_id: id,
      message: { message_id: id, from: { id: 99, is_bot: false, first_name: "User" }, chat, text, message_thread_id: threadId },
    });

    function setupTurn() {
      const client = createMockClient();
      const session = { client, conversation: Symbol(), isStreaming: false };
      vi.mocked(client.prompt).mockImplementation(async () => { session.isStreaming = true; });
      setup([], new Map([[200, "s1"]]), new Map([["s1", 200]]), new Map([["s1", session]]));
      bridge.setGeneralSession("s1");
      return session;
    }

    it.each(["sent", "resolves", "rejects"] as const)("finalizes a %s failed placeholder separately from the next reply", async (placeholderOutcome) => {
      const session = setupTurn();
      const placeholder = deferMessage();
      const send = vi.mocked(api.sendMessage);
      if (placeholderOutcome === "sent") send.mockResolvedValueOnce({ message_id: 10, chat });
      else send.mockReturnValueOnce(placeholder.promise);
      send.mockResolvedValueOnce({ message_id: 20, chat });

      await bridge._testInjectUpdates([inbound("first", 1)]);
      bridge.handleStreamingChunk("s1", "partial first");
      const queued = bridge._testInjectUpdates([inbound("second", 2, 200)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.client.prompt).toHaveBeenCalledTimes(1);
      expect(send.mock.calls).toEqual([[CHAT_ID, "\u2026", {}]]);
      session.isStreaming = false;
      bridge.handleTurnFailure("s1");
      bridge.handleTurnFailure("s1");
      await vi.advanceTimersByTimeAsync(0);
      expect(session.client.prompt).toHaveBeenCalledTimes(2);
      await queued;

      bridge.handleStreamingChunk("s1", "partial second");
      session.isStreaming = false;
      bridge.handleAgentEnd("s1", "second final");
      if (placeholderOutcome === "resolves") placeholder.resolve({ message_id: 10, chat });
      if (placeholderOutcome === "rejects") placeholder.reject(new Error("private CLI information"));
      await vi.advanceTimersByTimeAsync(5000);

      const edits = vi.mocked(api.editMessageText).mock.calls;
      expect(edits).toContainEqual([CHAT_ID, 20, "second final", { parse_mode: "HTML" }]);
      expect(edits.filter(call => call[1] === 10)).toEqual(placeholderOutcome === "rejects" ? [] : [
        [CHAT_ID, 10, retryNotice, { parse_mode: "HTML" }],
      ]);
      expect(send.mock.calls.filter(call => call[1] === retryNotice)).toEqual(placeholderOutcome === "rejects" ? [
        [CHAT_ID, retryNotice, { parse_mode: "HTML" }],
      ] : []);
      expect(send.mock.calls.filter(call => call[1].includes("Done"))).toEqual([
        [CHAT_ID, expect.stringContaining("Done"), { parse_mode: "HTML", message_thread_id: 200 }],
      ]);
      expect(session.client.abort).not.toHaveBeenCalled();
    });

    it.each([undefined, 200])("sends one failure notice with no text in thread %s", async threadId => {
      const session = setupTurn();
      await bridge._testInjectUpdates([inbound("will fail", 1, threadId)]);
      session.isStreaming = false;
      bridge.handleTurnFailure("s1");
      bridge.handleTurnFailure("s1");
      vi.mocked(api.sendChatAction).mockClear();
      await vi.advanceTimersByTimeAsync(5000);

      expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith(CHAT_ID, retryNotice, {
        parse_mode: "HTML", ...(threadId === undefined ? {} : { message_thread_id: threadId }),
      });
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(api.sendChatAction).not.toHaveBeenCalled();
    });

    it("waits for an in-flight edit before editing the linked placeholder on failure", async () => {
      setupTurn();
      const partialEdit = deferMessage();
      vi.mocked(api.editMessageText).mockReturnValueOnce(partialEdit.promise);
      bridge.handleStreamingChunk("s1", "partial first");
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.editMessageText).toHaveBeenCalledExactlyOnceWith(CHAT_ID, 1, "partial first", { parse_mode: "HTML" });
      bridge.handleStreamingChunk("s1", " more partial");
      bridge.handleTurnFailure("s1");
      await vi.advanceTimersByTimeAsync(3000);
      expect(api.editMessageText).toHaveBeenCalledTimes(1);
      partialEdit.resolve({ message_id: 1, chat });
      await vi.advanceTimersByTimeAsync(3000);
      expect(api.editMessageText).toHaveBeenCalledTimes(2);
      expect(api.editMessageText).toHaveBeenLastCalledWith(CHAT_ID, 1, retryNotice, { parse_mode: "HTML" });
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("does not send a new message for a local failure with no placeholder", async () => {
      setupTurn();
      bridge.handleTurnFailure("s1");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).not.toHaveBeenCalled();
      expect(api.editMessageText).not.toHaveBeenCalled();
    });

    it("sends a retry notice to the same topic if a failed placeholder was deleted", async () => {
      const session = setupTurn();
      await bridge._testInjectUpdates([inbound("will fail", 1, 200)]);
      bridge.handleStreamingChunk("s1", "partial answer");
      await vi.advanceTimersByTimeAsync(0);
      vi.mocked(api.editMessageText).mockRejectedValueOnce(new Error("message to edit not found"));
      session.isStreaming = false;
      bridge.handleTurnFailure("s1");
      await vi.advanceTimersByTimeAsync(5000);

      expect(vi.mocked(api.sendMessage).mock.calls).toEqual([
        [CHAT_ID, "\u2026", { message_thread_id: 200 }],
        [CHAT_ID, retryNotice, { parse_mode: "HTML", message_thread_id: 200 }],
      ]);
    });

    it.each(["topic reassignment", "bridge disposal"] as const)("drops a delayed terminal edit after %s", async (outcome) => {
      const session = setupTurn();
      const placeholder = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(placeholder.promise);
      await bridge._testInjectUpdates([inbound("linked prompt", 1, 200)]);
      bridge.handleStreamingChunk("s1", "partial answer");
      session.isStreaming = false;
      bridge.handleAgentEnd("s1", "final answer");
      if (outcome === "topic reassignment") vi.mocked(topicManager.getSessionForTopic).mockReturnValue("s2");
      else bridge.clearStreamingState();
      placeholder.resolve({ message_id: 10, chat });
      await vi.advanceTimersByTimeAsync(5000);

      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(vi.mocked(api.sendMessage).mock.calls.some(call => call[1] === "final answer")).toBe(false);
    });

    it("keeps restart status in the topic where the button was tapped during a General reply", async () => {
      setupTurn();
      await bridge._testInjectUpdates([inbound("General prompt", 1)]);
      const onRestart = vi.fn().mockResolvedValue(true);
      bridge.setOnRestartRequest(onRestart);
      await bridge._testInjectUpdates([{
        update_id: 2,
        callback_query: {
          id: "restart-linked",
          from: { id: 99, is_bot: false, first_name: "User" },
          message: { message_id: 2, chat, message_thread_id: 200 },
          data: "restart:s1",
        },
      }]);
      expect(onRestart).toHaveBeenCalledExactlyOnceWith("s1");
      expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith(CHAT_ID, expect.stringContaining("Restarting"), { message_thread_id: 200 });
    });

    it("ignores a cancelled preparation that rejects after the next turn starts", async () => {
      const session = setupTurn();
      let rejectPreparation!: (reason: Error) => void;
      vi.mocked(session.client.prompt).mockReturnValueOnce(new Promise((_, reject) => { rejectPreparation = reject; }));
      const delivery = bridge._testInjectUpdates([inbound("cancel me", 1), inbound("keep me", 2, 200)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.client.prompt).toHaveBeenCalledTimes(1);
      bridge.clearStreamingState("s1");
      await vi.advanceTimersByTimeAsync(0);
      expect(session.client.prompt).toHaveBeenCalledTimes(2);
      await delivery;

      bridge.handleStreamingChunk("s1", "next draft");
      rejectPreparation(new Error("canceled after startup"));
      await vi.advanceTimersByTimeAsync(0);
      session.isStreaming = false;
      bridge.handleAgentEnd("s1", "next final");
      expect(api.editMessageText).toHaveBeenCalledExactlyOnceWith(CHAT_ID, 1, "next final", { parse_mode: "HTML" });
      expect(vi.mocked(api.sendMessage).mock.calls).toEqual([
        [CHAT_ID, "\u2026", { message_thread_id: 200 }],
        [CHAT_ID, expect.stringContaining("Done"), { parse_mode: "HTML", message_thread_id: 200 }],
      ]);
    });

    it("finalizes two successful replies even if the first placeholder is still pending", async () => {
      const session = setupTurn();
      const firstPlaceholder = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(firstPlaceholder.promise);
      await bridge._testInjectUpdates([inbound("first", 1)]);
      bridge.handleStreamingChunk("s1", "first draft");
      const queued = bridge._testInjectUpdates([inbound("second", 2, 200)]);
      await vi.advanceTimersByTimeAsync(0);
      session.isStreaming = false;
      bridge.handleAgentEnd("s1", "first final");
      await queued;
      bridge.handleStreamingChunk("s1", "second draft");
      session.isStreaming = false;
      bridge.handleAgentEnd("s1", "second final");
      await vi.advanceTimersByTimeAsync(0);
      firstPlaceholder.resolve({ message_id: 10, chat });
      await vi.advanceTimersByTimeAsync(3000);

      expect(vi.mocked(api.editMessageText).mock.calls).toEqual([
        [CHAT_ID, 1, "second final", { parse_mode: "HTML" }],
        [CHAT_ID, 10, "first final", { parse_mode: "HTML" }],
      ]);
      expect(vi.mocked(api.sendMessage).mock.calls.map(call => call[2])).toEqual([
        {}, { parse_mode: "HTML" }, { message_thread_id: 200 }, { parse_mode: "HTML", message_thread_id: 200 },
      ]);
    });
  });

  describe("streaming", () => {
    it("sends placeholder on first chunk and stores message_id", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.handleStreamingChunk("s1", "hello");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).toHaveBeenCalledWith(CHAT_ID, "…", { message_thread_id: 300 });
    });

    it("accumulates multiple rapid chunks", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.handleStreamingChunk("s1", "a");
      await vi.advanceTimersByTimeAsync(0); // placeholder sends
      bridge.handleStreamingChunk("s1", "b");
      bridge.handleStreamingChunk("s1", "c");
      await vi.advanceTimersByTimeAsync(2000); // throttle fires
      expect(api.editMessageText).toHaveBeenCalledWith(
        CHAT_ID, 1, expect.stringContaining("abc"), { parse_mode: "HTML" },
      );
    });

    it("throttles edits to one per 2s window", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.handleStreamingChunk("s1", "a");
      await vi.advanceTimersByTimeAsync(0);
      bridge.handleStreamingChunk("s1", "b");
      await vi.advanceTimersByTimeAsync(500);
      bridge.handleStreamingChunk("s1", "c");
      await vi.advanceTimersByTimeAsync(500);
      // Only 1s elapsed since schedule — no edit yet
      expect(api.editMessageText).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000); // 2s total
      expect(api.editMessageText).toHaveBeenCalledTimes(1);
    });

    it("final flush clears timer and edits immediately", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.handleStreamingChunk("s1", "partial");
      await vi.advanceTimersByTimeAsync(0); // placeholder
      bridge.handleStreamingChunk("s1", " more");
      // Don't advance timer — pending edit is scheduled
      bridge.handleStreamEnd("s1", "final text");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.editMessageText).toHaveBeenCalledWith(CHAT_ID, 1, "final text", { parse_mode: "HTML" });
    });

    it("clearStreamingState cancels only that session's pending edits", async () => {
      setup([], new Map(), new Map([["s1", 300], ["s2", 400]]));
      const chat = { id: CHAT_ID, type: "supergroup" };
      vi.mocked(api.sendMessage)
        .mockResolvedValueOnce({ message_id: 1, chat })
        .mockResolvedValueOnce({ message_id: 2, chat });
      bridge.handleStreamingChunk("s1", "cancelled edit");
      bridge.handleStreamingChunk("s2", "unrelated edit");
      await vi.advanceTimersByTimeAsync(0);
      bridge.clearStreamingState("s1");
      await vi.advanceTimersByTimeAsync(3000);
      expect(vi.mocked(api.editMessageText).mock.calls).toEqual([[
        CHAT_ID, 2, "unrelated edit", { parse_mode: "HTML" },
      ]]);
    });

    it("stops typing only for the cleared session", async () => {
      const first = createMockClient();
      const second = createMockClient();
      const firstSession = { client: first, isStreaming: false };
      const secondSession = { client: second, isStreaming: false };
      vi.mocked(first.prompt).mockImplementation(async () => { firstSession.isStreaming = true; });
      vi.mocked(second.prompt).mockImplementation(async () => { secondSession.isStreaming = true; });
      setup([], new Map([[200, "s1"], [300, "s2"]]), new Map([["s1", 200], ["s2", 300]]), new Map([
        ["s1", firstSession],
        ["s2", secondSession],
      ]));
      const promptUpdate = (threadId: number, id: number): TelegramUpdate => ({
        update_id: id,
        message: {
          message_id: id,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: `prompt ${id}`,
          message_thread_id: threadId,
        },
      });
      await bridge._testInjectUpdates([promptUpdate(200, 1), promptUpdate(300, 2)]);
      expect(api.sendChatAction).toHaveBeenCalledWith(CHAT_ID, "typing", { message_thread_id: 200 });
      expect(api.sendChatAction).toHaveBeenCalledWith(CHAT_ID, "typing", { message_thread_id: 300 });
      vi.mocked(api.sendChatAction).mockClear();

      bridge.clearStreamingState("s1");
      firstSession.isStreaming = false;
      await vi.advanceTimersByTimeAsync(4500);
      expect(vi.mocked(api.sendChatAction).mock.calls).toEqual([[CHAT_ID, "typing", { message_thread_id: 300 }]]);
      expect(api.sendMessage).not.toHaveBeenCalled();

      await bridge._testInjectUpdates([promptUpdate(200, 3)]);
      expect(api.sendChatAction).toHaveBeenLastCalledWith(CHAT_ID, "typing", { message_thread_id: 200 });
      bridge.handleAgentEnd("s1");
      expect(api.sendMessage).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining("Done  <i>0.0s</i>"), {
        parse_mode: "HTML",
        message_thread_id: 200,
      });
    });

    it.each(["resolves", "rejects"])("keeps replacement edits when an old placeholder %s", async (outcome) => {
      setup([], new Map(), new Map([["s1", 300]]));
      const oldPlaceholder = deferMessage();
      const chat = { id: CHAT_ID, type: "supergroup" };
      vi.mocked(api.sendMessage)
        .mockReturnValueOnce(oldPlaceholder.promise)
        .mockResolvedValueOnce({ message_id: 2, chat });

      bridge.handleStreamingChunk("s1", "discarded reply");
      bridge.clearStreamingState("s1");
      bridge.handleStreamingChunk("s1", "replacement reply");
      await vi.advanceTimersByTimeAsync(500);
      if (outcome === "resolves") oldPlaceholder.resolve({ message_id: 1, chat });
      else oldPlaceholder.reject(new Error("placeholder failed"));
      await vi.advanceTimersByTimeAsync(2500);

      expect(vi.mocked(api.editMessageText).mock.calls).toEqual([[
        CHAT_ID, 2, "replacement reply", { parse_mode: "HTML" },
      ]]);
    });

    it.each(["resolves", "rejects"])("drops the cancelled final flush when its placeholder %s", async (outcome) => {
      setup([], new Map(), new Map([["s1", 300]]));
      const placeholder = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(placeholder.promise);
      bridge.handleStreamingChunk("s1", "partial reply");
      bridge.handleStreamEnd("s1", "discarded final");
      bridge.clearStreamingState("s1");
      if (outcome === "resolves") placeholder.resolve({ message_id: 1, chat: { id: CHAT_ID, type: "supergroup" } });
      else placeholder.reject(new Error("placeholder failed"));
      await vi.advanceTimersByTimeAsync(3000);

      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
    });

    it.each(["resolves", "rejects"])("delivers a normal final reply when its placeholder %s", async (outcome) => {
      setup([], new Map(), new Map([["s1", 300]]));
      const placeholder = deferMessage();
      vi.mocked(api.sendMessage).mockReturnValueOnce(placeholder.promise);
      bridge.handleStreamingChunk("s1", "partial reply");
      bridge.handleStreamEnd("s1", "final reply");
      if (outcome === "resolves") placeholder.resolve({ message_id: 1, chat: { id: CHAT_ID, type: "supergroup" } });
      else placeholder.reject(new Error("placeholder failed"));
      await vi.advanceTimersByTimeAsync(3000);

      if (outcome === "resolves") {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
        expect(vi.mocked(api.editMessageText).mock.calls).toEqual([[CHAT_ID, 1, "final reply", { parse_mode: "HTML" }]]);
      } else {
        expect(api.editMessageText).not.toHaveBeenCalled();
        expect(api.sendMessage).toHaveBeenCalledTimes(2);
        expect(api.sendMessage).toHaveBeenLastCalledWith(CHAT_ID, "final reply", { parse_mode: "HTML", message_thread_id: 300 });
      }
    });

    it("does not drop a new reply when an old final edit settles after clearing", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      const firstEdit = deferMessage();
      const chat = { id: CHAT_ID, type: "supergroup" };
      vi.mocked(api.sendMessage)
        .mockResolvedValueOnce({ message_id: 1, chat })
        .mockResolvedValueOnce({ message_id: 2, chat });
      vi.mocked(api.editMessageText).mockReturnValueOnce(firstEdit.promise);

      bridge.handleStreamingChunk("s1", "first reply");
      await vi.advanceTimersByTimeAsync(0);
      bridge.handleStreamEnd("s1", "first final");
      expect(api.editMessageText).toHaveBeenCalledWith(CHAT_ID, 1, "first final", { parse_mode: "HTML" });
      bridge.clearStreamingState("s1");

      bridge.handleStreamingChunk("s1", "next reply");
      await vi.advanceTimersByTimeAsync(0);
      firstEdit.resolve({ message_id: 1, chat });
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.editMessageText).toHaveBeenCalledTimes(2);
      expect(api.editMessageText).toHaveBeenLastCalledWith(CHAT_ID, 2, "next reply", { parse_mode: "HTML" });
    });

    it("does nothing when granularity is off", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.setStreamingGranularity("off");
      bridge.handleStreamingChunk("s1", "data");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("final-only mode skips chunks, handleStreamEnd sends nothing without prior chunks state", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.setStreamingGranularity("final-only");
      bridge.handleStreamingChunk("s1", "data");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).not.toHaveBeenCalled();
      // handleStreamEnd with no streaming state (no messageId) does nothing
      bridge.handleStreamEnd("s1", "final");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.editMessageText).not.toHaveBeenCalled();
    });

    it("swallows 'message is not modified' error", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      (api.editMessageText as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("message is not modified"),
      );
      bridge.handleStreamingChunk("s1", "data");
      await vi.advanceTimersByTimeAsync(0); // placeholder
      bridge.handleStreamingChunk("s1", "more");
      await vi.advanceTimersByTimeAsync(2000); // throttle fires, edit throws
      // Should not crash — logger captures it
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("not modified"),
      );
    });

    it("swallows 400 deleted message error", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      (api.editMessageText as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("message to edit not found"),
      );
      bridge.handleStreamingChunk("s1", "data");
      await vi.advanceTimersByTimeAsync(0);
      bridge.handleStreamingChunk("s1", "more");
      await vi.advanceTimersByTimeAsync(2000);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("deleted"),
      );
    });

    it("truncates text over 4096 chars on edit", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      bridge.handleStreamingChunk("s1", "x".repeat(5000));
      await vi.advanceTimersByTimeAsync(0); // placeholder
      bridge.handleStreamEnd("s1", "y".repeat(5000));
      await vi.advanceTimersByTimeAsync(0);
      const editCall = (api.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0];
      expect((editCall[2] as string).length).toBe(4096);
      expect((editCall[2] as string).endsWith("…(truncated)")).toBe(true);
    });

    it("handleStreamEnd with no prior chunks deletes state silently", async () => {
      setup([], new Map(), new Map([["s1", 300]]));
      // No chunks sent, call handleStreamEnd directly
      bridge.handleStreamEnd("s1", "final text");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(api.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("continues polling after getUpdates error", async () => {
      api = {
        getUpdates: vi.fn().mockRejectedValueOnce(new Error("fail")).mockResolvedValue([]),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api,
        topicManager as unknown as TopicManager,
        (id) => sessions.get(id),
        logger,
        BOT_TOKEN,
        CHAT_ID,
      );
      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("getUpdates error"),
      );
      // After error, backoff ~4000-4999ms; advance past it
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.getUpdates).toHaveBeenCalledTimes(2); // retried after backoff
    });

    it("continues polling after prompt error", async () => {
      const client = createMockClient();
      (client.prompt as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("prompt fail"));
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "hi",
          message_thread_id: 200,
        },
      }]);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("prompt error"),
      );
    });
  });

  describe("exponential backoff", () => {
    it("increases delay on consecutive errors", async () => {
      api = {
        getUpdates: vi.fn().mockRejectedValue(new Error("network down")),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0); // first poll fails
      expect(api.getUpdates).toHaveBeenCalledTimes(1);

      // After first error: backoff = min(2000*2^1, 30000) + jitter(0-999) = 4000-4999ms
      // Advance past max possible delay
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.getUpdates).toHaveBeenCalledTimes(2);

      // After second error: backoff = min(2000*2^2, 30000) + jitter = 8000-8999ms
      await vi.advanceTimersByTimeAsync(9000);
      expect(api.getUpdates).toHaveBeenCalledTimes(3);
    });

    it("resets backoff on success", async () => {
      let callCount = 0;
      api = {
        getUpdates: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.reject(new Error("fail"));
          return Promise.resolve([]);
        }),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0); // first poll fails

      // Advance past backoff
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.getUpdates).toHaveBeenCalledTimes(2); // second call succeeds

      // After success, next poll should be at BASE_DELAY (2000ms), not backoff
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.getUpdates).toHaveBeenCalledTimes(3);
    });

    it("caps delay at MAX_DELAY_MS even after 100 errors", async () => {
      api = {
        getUpdates: vi.fn().mockRejectedValue(new Error("down")),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      // Run through many errors
      for (let i = 0; i < 100; i++) {
        await vi.advanceTimersByTimeAsync(31000); // MAX_DELAY + max jitter
      }

      // Verify backoff log message shows delay <= 31000 (30000 + 999 jitter)
      const calls = (logger.info as ReturnType<typeof vi.fn>).mock.calls;
      const backoffLogs = calls.filter((c: string[]) => c[0].includes("backoff"));
      for (const log of backoffLogs) {
        const match = log[0].match(/backoff (\d+)ms/);
        if (match) {
          expect(parseInt(match[1], 10)).toBeLessThanOrEqual(31000);
        }
      }
    });

    it("stopPolling clears backoff state", async () => {
      api = {
        getUpdates: vi.fn()
          .mockRejectedValueOnce(new Error("fail"))
          .mockRejectedValueOnce(new Error("fail"))
          .mockResolvedValue([]),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0); // error 1
      await vi.advanceTimersByTimeAsync(5000); // error 2
      bridge.stopPolling();

      // Restart — should use BASE_DELAY, not continued backoff
      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0); // succeeds
      // Next poll at BASE_DELAY
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.getUpdates).toHaveBeenCalledTimes(4); // 2 errors + 1 restart + 1 base delay
    });

    it("stopPolling during backoff wait clears timer", async () => {
      api = {
        getUpdates: vi.fn().mockRejectedValue(new Error("fail")),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0); // first poll fails, backoff timer set
      bridge.stopPolling(); // should clear the timer

      await vi.advanceTimersByTimeAsync(60000); // wait well past any backoff
      expect(api.getUpdates).toHaveBeenCalledTimes(1); // no zombie poll
    });

    it("logs backoff delay and consecutive error count", async () => {
      api = {
        getUpdates: vi.fn().mockRejectedValue(new Error("timeout")),
        sendMessage: vi.fn(),
      } as unknown as TelegramApi;
      topicManager = createMockTopicManager();
      logger = createLogger();
      sessions = new Map();
      bridge = new TelegramBridge(
        api, topicManager as unknown as TopicManager,
        (id) => sessions.get(id), logger, BOT_TOKEN, CHAT_ID,
      );

      bridge.startPolling();
      await vi.advanceTimersByTimeAsync(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringMatching(/attempt 1, backoff \d+ms/),
      );
    });
  });

  describe("photo routing", () => {
    const photoSizes = [
      { file_id: "small", file_unique_id: "s", width: 90, height: 90 },
      { file_id: "large", file_unique_id: "l", width: 800, height: 600 },
    ];

    it("does not deliver a photo whose conversation changes during download", async () => {
      const oldClient = createMockClient();
      const replacement = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map([["s1", 200]]), new Map([
        ["s1", { client: oldClient, conversation: Symbol(), isStreaming: false }],
      ]));
      let finishDownload!: (image: { base64: string; mimeType: string }) => void;
      vi.mocked(api.downloadFile).mockReturnValueOnce(new Promise(resolve => { finishDownload = resolve; }));
      const delivery = bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1, from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" }, message_thread_id: 200,
          photo: [{ file_id: "p1", file_unique_id: "u1", width: 100, height: 100 }],
        },
      }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(api.downloadFile).toHaveBeenCalledTimes(1);
      sessions.set("s1", { client: replacement, conversation: Symbol(), isStreaming: false });
      finishDownload({ base64: "aW1hZ2VkYXRh", mimeType: "image/jpeg" });
      await delivery;
      expect(oldClient.prompt).not.toHaveBeenCalled();
      expect(replacement.prompt).not.toHaveBeenCalled();
    });

    it("routes photo-only message with image", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          photo: photoSizes,
          message_thread_id: 200,
        },
      }]);
      expect(api.getFile).toHaveBeenCalledWith("large");
      expect(api.downloadFile).toHaveBeenCalledWith("photos/file_0.jpg");
      expect(client.prompt).toHaveBeenCalledWith("", [
        { type: "image", data: "aW1hZ2VkYXRh", mimeType: "image/jpeg" },
      ]);
    });

    it("routes photo+caption with caption as text and image", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          photo: photoSizes,
          caption: "Check this out",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("Check this out", [
        { type: "image", data: "aW1hZ2VkYXRh", mimeType: "image/jpeg" },
      ]);
    });

    it("download failure with caption falls back to text-only prompt", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      (api.downloadFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("network"));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          photo: photoSizes,
          caption: "Fallback text",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("Fallback text", undefined);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("Failed to download photo"),
      );
    });

    it("download failure without caption skips message", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      (api.downloadFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("timeout"));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          photo: photoSizes,
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("No caption/text after download failure"),
      );
    });

    it("getFile returns no file_path — falls back gracefully", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      (api.getFile as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        file_id: "large", file_unique_id: "l",
      });
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          photo: photoSizes,
          caption: "Has caption",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("Has caption", undefined);
    });

    it("text message still routes normally (regression guard)", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "plain text",
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("plain text", undefined);
      expect(api.getFile).not.toHaveBeenCalled();
    });

    it("empty photo array treated as text-only", async () => {
      const client = createMockClient();
      setup([], new Map([[200, "s1"]]), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      await bridge._testInjectUpdates([{
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text: "has text",
          photo: [],
          message_thread_id: 200,
        },
      }]);
      expect(client.prompt).toHaveBeenCalledWith("has text", undefined);
      expect(api.getFile).not.toHaveBeenCalled();
    });
  });

  describe("project finder", () => {
    beforeEach(() => {
      setup();
      vi.mocked(fs.promises.readdir).mockRejectedValue(new Error("ENOENT"));
    });

    function mockDirs(baseDir: string, subdirs: string[]) {
      vi.mocked(fs.promises.readdir).mockResolvedValue(
        subdirs.map((name) => ({
          name,
          isDirectory: () => true,
          isFile: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          isSymbolicLink: () => false,
          path: baseDir,
          parentPath: baseDir,
        })) as any,
      );
    }

    it("returns empty when no search dirs configured", async () => {
      expect(await bridge.findProjects("rokketdocs")).toEqual([]);
    });

    it("finds exact folder name match", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", ["RokketDocs", "OtherProject"]);
      const results = await bridge.findProjects("rokketdocs");
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("RokketDocs");
    });

    it("finds partial match", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", ["RokketDocs-Frontend", "Backend"]);
      const results = await bridge.findProjects("rokketdocs");
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("RokketDocs-Frontend");
    });

    it("strips stop words from query", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", ["RokketDocs", "MyApp"]);
      const results = await bridge.findProjects("hey launch my rokketdocs folder please");
      expect(results).toHaveLength(1);
      expect(results[0]).toContain("RokketDocs");
    });

    it("ranks exact match higher than partial", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", ["RokketDocs-Old", "RokketDocs"]);
      const results = await bridge.findProjects("rokketdocs");
      expect(results[0]).toContain("RokketDocs");
    });

    it("skips hidden directories", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", [".hidden", "Visible"]);
      const results = await bridge.findProjects("hidden");
      expect(results).toEqual([]);
    });

    it("returns empty when all words are stop words", async () => {
      bridge.setProjectSearchDirs(["/projects"]);
      mockDirs("/projects", ["SomeProject"]);
      const results = await bridge.findProjects("hey launch my project");
      expect(results).toEqual([]);
    });
  });

  describe("parseLaunchCommand", () => {
    beforeEach(() => setup());

    it("parses an explicit /launch <path>", () => {
      expect(bridge.parseLaunchCommand("/launch /tmp/foo")).toBe("/tmp/foo");
    });

    it("parses natural 'open <path>'", () => {
      expect(bridge.parseLaunchCommand("open /tmp/bar")).toBe("/tmp/bar");
    });

    it("parses natural 'launch gsd in <path>'", () => {
      expect(bridge.parseLaunchCommand("launch gsd in /tmp/baz")).toBe("/tmp/baz");
    });

    it("returns null for a non-launch message", () => {
      expect(bridge.parseLaunchCommand("hello there")).toBeNull();
    });
  });

  describe("general chat project launcher", () => {
    beforeEach(() => {
      vi.mocked(fs.promises.readdir).mockRejectedValue(new Error("ENOENT"));
    });

    function mockProjectDirs(subdirs: string[]) {
      vi.mocked(fs.promises.readdir).mockResolvedValue(
        subdirs.map((name) => ({
          name,
          isDirectory: () => true,
          isFile: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          isSymbolicLink: () => false,
          path: "/projects",
          parentPath: "/projects",
        })) as any,
      );
    }

    function generalMessage(text: string): TelegramUpdate {
      return {
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 99, is_bot: false, first_name: "User" },
          chat: { id: CHAT_ID, type: "supergroup" },
          text,
          // no message_thread_id → General topic
        },
      } as TelegramUpdate;
    }

    it("auto-launches when a single project matches", async () => {
      setup();
      const launchHandler = vi.fn().mockResolvedValue(undefined);
      bridge.setOnLaunchRequest(launchHandler);
      bridge.setProjectSearchDirs(["/projects"]);
      mockProjectDirs(["RokketDocs"]);

      await bridge._testInjectUpdates([generalMessage("hey launch rokketdocs")]);

      expect(launchHandler).toHaveBeenCalled();
      expect(launchHandler.mock.calls[0][0]).toContain("RokketDocs");
    });

    it("launches an explicit /launch <path> literally", async () => {
      setup();
      const launchHandler = vi.fn().mockResolvedValue(undefined);
      bridge.setOnLaunchRequest(launchHandler);
      bridge.setProjectSearchDirs(["/projects"]);

      await bridge._testInjectUpdates([generalMessage("/launch /tmp/explicit")]);

      expect(launchHandler).toHaveBeenCalledWith("/tmp/explicit");
    });

    it("posts a numbered list when several projects match", async () => {
      setup();
      bridge.setProjectSearchDirs(["/projects"]);
      mockProjectDirs(["RokketDocs", "RokketDocsV2"]);

      await bridge._testInjectUpdates([generalMessage("rokketdocs")]);

      expect(api.sendMessage).toHaveBeenCalledWith(
        CHAT_ID,
        expect.stringContaining("Found multiple matches"),
        expect.anything(),
      );
    });

    it("launches the chosen project on a numbered reply", async () => {
      setup();
      const launchHandler = vi.fn().mockResolvedValue(undefined);
      bridge.setOnLaunchRequest(launchHandler);
      bridge.setProjectSearchDirs(["/projects"]);
      mockProjectDirs(["RokketDocs", "RokketDocsV2"]);

      await bridge._testInjectUpdates([generalMessage("rokketdocs")]);
      await bridge._testInjectUpdates([generalMessage("2")]);

      expect(launchHandler).toHaveBeenCalledTimes(1);
      expect(launchHandler.mock.calls[0][0]).toContain("RokketDocsV2");
    });

    it("hints to launch a project when dirs are configured but nothing matches", async () => {
      setup();
      bridge.setProjectSearchDirs(["/projects"]);
      vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);

      await bridge._testInjectUpdates([generalMessage("something unrelated")]);

      expect(api.sendMessage).toHaveBeenCalledWith(
        CHAT_ID,
        expect.stringContaining("Try telling me which project to launch"),
        expect.anything(),
      );
    });

    it("falls back to the sync hint when no dirs and no session", async () => {
      setup();

      await bridge._testInjectUpdates([generalMessage("some message")]);

      expect(api.sendMessage).toHaveBeenCalledWith(
        CHAT_ID,
        expect.stringContaining("No session is linked to General"),
        expect.anything(),
      );
    });

    it("routes to the leader session when nothing matches but a session exists", async () => {
      const client = createMockClient();
      setup([], new Map(), new Map(), new Map([["s1", { client, isStreaming: false }]]));
      bridge.setGeneralSession("s1");
      bridge.setProjectSearchDirs(["/projects"]);
      vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);

      await bridge._testInjectUpdates([generalMessage("hello from general")]);

      expect(client.prompt).toHaveBeenCalledWith("hello from general", undefined);
    });
  });
});
