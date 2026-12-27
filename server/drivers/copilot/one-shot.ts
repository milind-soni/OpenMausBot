// One reply from the model alone, for a short text OpenMausBot writes for itself, such as a chat's title.
import { randomUUID } from "node:crypto";
import type { CopilotClient, SessionEvent } from "@microsoft/copilot-sdk";
import { turnFailure } from "./failures.ts";
import { ModelSelection, selectOption } from "./model-selection.ts";
import type { ModelCatalogue } from "./models.ts";
import { addUsage, noUsage, promptMessage, type PromptResult } from "./prompt.ts";
import type { BridgeError } from "./sdk.ts";
import { ACCESS_LEVELS, inBareSession } from "./session-options.ts";
import type { AcpUpdate } from "./updates.ts";

const REPLY_MS = 600_000;

export interface CopilotOneShotOptions {
  client: CopilotClient;
  cwd: string;
  models: ModelCatalogue;
  update(update: AcpUpdate): void;
}

export class CopilotOneShot {
  readonly id = randomUUID();
  readonly #client: CopilotClient;
  readonly #cwd: string;
  readonly #models: ModelSelection;
  readonly #update: (update: AcpUpdate) => void;

  constructor({ client, cwd, models, update }: CopilotOneShotOptions) {
    this.#client = client;
    this.#cwd = cwd;
    this.#models = new ModelSelection(models);
    this.#update = update;
  }

  get ownModel(): boolean {
    return this.#models.own;
  }

  get configOptions(): unknown[] {
    return [...this.#models.options, selectOption("mode", "mode", "ask", ACCESS_LEVELS)];
  }

  pickModel(id: string): void {
    this.#models.pick(id);
  }

  pickLevel(level: string): void {
    this.#models.pickLevel(level);
  }

  /** It has no tools, so there is nothing to allow. */
  async setAccess(): Promise<void> {}
  async setPictures(): Promise<void> {}
  async stop(): Promise<void> {}
  async close(): Promise<void> {}

  /** Leaves no session behind: the process is ended as soon as the reply is out, so that comes first. */
  async prompt(blocks: unknown): Promise<PromptResult> {
    const usage = noUsage();
    let failure = null as BridgeError | null;
    const read = (event: SessionEvent) => {
      failure ??= turnFailure(event, undefined, true);
      if (event.type === "assistant.usage") addUsage(usage, event.data);
    };
    try {
      return await inBareSession(this.#client, this.#cwd, read, async (session) => {
        await this.#models.apply(session, async () => ({}));
        const reply = await session.sendAndWait(promptMessage(blocks), REPLY_MS);
        if (failure) throw failure;
        if (reply) this.#update({ sessionUpdate: "agent_message_chunk", messageId: reply.data.messageId, content: { type: "text", text: reply.data.content } });
        return { stopReason: "end_turn", usage };
      });
    } catch (error) {
      throw failure ?? error;
    }
  }
}
