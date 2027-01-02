import { createChannelRuntime } from "../channels/runtime.ts";
import { relayChannelReplies } from "../channels/outbound.ts";
import { createChannelStore } from "../channels/store.ts";
import type { DirectSendInput } from "../direct-send.ts";
import { addHeldSecretScrubber } from "../redact.ts";
import type { Store } from "../store.ts";

export interface ChatChannelsHostDeps {
  dataDir: string;
  store: Pick<Store, "taskByThread" | "createTask" | "botByThread" | "onChange">;
  send(input: DirectSendInput): Promise<unknown>;
  log?(line: string): void;
}

export function createChatChannelsHost(deps: ChatChannelsHostDeps) {
  const channels = createChannelStore(deps.dataDir);
  addHeldSecretScrubber((text) => channels.scrub(text));
  const runtime = createChannelRuntime({
    store: channels,
    hooks: {
      threadExists: (botId, threadId) => Boolean(deps.store.taskByThread(botId, threadId)),
      createThread: ({ botId, suggestedTitle }) => deps.store.createTask(botId, suggestedTitle, false)?.threadId ?? null,
      deliver: async ({ botId, threadId, text, sendId, sender, platform }) => {
        const name = sender.name?.trim() || sender.username?.trim() || sender.id;
        await deps.send({
          botId, threadId, text, sendId,
          sender: { id: `channel:${platform}:${sender.id}`, name },
          trigger: { kind: "user", label: `Discord · ${name}` },
          personPresent: true,
        });
      },
    },
    ...(deps.log ? { log: deps.log } : {}),
  });
  const stopReplies = relayChannelReplies({ store: deps.store, channels, runtime });
  deps.store.onChange((change) => {
    if (change.type !== "bot.deleted") return;
    void runtime.forgetBot(change.botId).catch((error: unknown) => {
      console.warn(`[channels] could not forget deleted bot ${change.botId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  return {
    runtime,
    stop: () => {
      stopReplies();
      return runtime.stop();
    },
  };
}
