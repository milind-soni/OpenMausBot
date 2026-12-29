// ACP has no steer method, so each agent takes a message into its running turn its own way: a slash command it
// advertises (`available_commands_update`, Hermes), an extension request (`_session/steering`, OpenCode 2.3.0), or a
// second session/prompt (Devin, 3000.13.4; Antigravity's CLI, 1.5.0).
import { readFile } from "node:fs/promises";

import type { SteerOutcome } from "../../contracts.ts";

export interface AcpImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/** How an agent takes a person's message into its running turn. */
export interface AcpCommandSteer {
  /** The slash command, as the agent advertises it in `available_commands_update`. */
  command: string;
  /** The agent's own answer to the command, one agent_message_chunk: "accepted" when it took the text, "refused" when
   * it provably did not, null for any other text. */
  answer(chunk: string): "accepted" | "refused" | null;
  steerImagePaths?: true;
}

/** An ACP extension request that leaves the turn's own prompt open. */
export interface AcpRequestSteer {
  kind: "request";
  method: string;
  /** Whether this process's `initialize` result reports the request. */
  supported(initializeResult: unknown): boolean;
  steerImagePaths?: true;
}

/** OpenCode 2.3+ and compatible DeepSeek Harness ACP profiles advertise this extension in `initialize`. */
export const SESSION_STEERING: AcpRequestSteer = {
  kind: "request",
  method: "_session/steering",
  supported: (init) => (init as { _meta?: { steering?: { supported?: unknown } } } | null)?._meta?.steering?.supported === true,
};

/** A second `session/prompt` joins the running turn: Devin, for a CLI whose `initialize` sets `agentCapabilities._meta[capability]`
 * (both prompts end together; their replies carry the same usage and the same `run`), and Grok, whose config opts in (`enabled`). */
export interface AcpPromptSteer {
  kind: "prompt";
  capability?: string;
  /** For an agent that does not announce the capability: whether this process's environment opts in. */
  enabled?(env: Record<string, string | undefined>): boolean;
  /** For an agent that steers from a release on, announcing nothing: whether this process's `initialize` result reports
   * such a release (Antigravity's CLI, 1.5.0). Asked before `enabled` and `capability`. */
  supported?(initializeResult: unknown): boolean;
  /** The run a prompt reply ends; replies of one run report their usage once. */
  run?(response: unknown): string | undefined;
  /** A steer reply that only reports its message was taken into the running turn; the turn's own reply is the outcome. */
  folded?(response: unknown): boolean;
}

export type AcpSteerSupport = AcpCommandSteer | AcpRequestSteer | AcpPromptSteer;

export interface AcpTurnSteering {
  /** True for the agent's answer to a steer still out, which is never part of the reply. */
  swallow(chunk: string): boolean;
  steer(text: string, images?: readonly AcpImageBlock[]): Promise<SteerOutcome>;
  /** The turn's own prompt is answered: no new steer starts. Null when no steer is out; otherwise resolves once they
   * have ended, and a steer the agent ran as a prompt of its own streams into this turn until then. */
  promptAnswered(): Promise<void> | null;
  /** Replies of the steer prompts that ended, once `promptAnswered` has resolved. */
  replies?: unknown[];
  /** A steer prompt that failed after it was reported as steered. */
  failure?: unknown;
  /** Every steer prompt that failed, in the order they failed. */
  failures?: unknown[];
  /** True once a steer was dispatched and not conclusively refused. */
  steered?: boolean;
}

/** The names an `available_commands_update` advertises, or null when it is not one. */
export function advertisedCommands(update: unknown): Set<string> | null {
  const commands = (update as { sessionUpdate?: unknown; availableCommands?: unknown } | null);
  if (commands?.sessionUpdate !== "available_commands_update" || !Array.isArray(commands.availableCommands)) return null;
  return new Set(commands.availableCommands.flatMap((command) => typeof command?.name === "string" ? [command.name] : []));
}

/** `running`: the turn's own prompt is out, nothing stopped it, and its session offers the command. `send` carries
 * one session/prompt text and settles when the agent answers it, fails, or the turn ends. */
export function acpTurnSteering(support: AcpCommandSteer, running: () => boolean, send: (text: string) => Promise<unknown>): AcpTurnSteering {
  let answered = false;
  let markAnswered = () => {};
  const answeredSignal = new Promise<void>((resolve) => { markAnswered = resolve; });
  const open = () => !answered && running();
  let flight: { verdict: "accepted" | "refused" | null; decide: (outcome: SteerOutcome) => void } | null = null;
  // One steer out at a time, so each answer belongs to the one steer that is out.
  let previous: Promise<void> = Promise.resolve();
  let out = 0;
  let steered = false;

  const start = (text: string): { outcome: Promise<SteerOutcome>; done: Promise<void> } => {
    const guidance = text.trim();
    if (!guidance || !open()) return { outcome: Promise.resolve("refused"), done: Promise.resolve() };
    let decide: (outcome: SteerOutcome) => void = () => {};
    let decided = false;
    const outcome = new Promise<SteerOutcome>((resolve) => {
      decide = (result) => {
        if (decided) return;
        decided = true;
        if (result !== "refused") steered = true;
        resolve(result);
      };
    });
    const own = { verdict: null as "accepted" | "refused" | null, decide };
    flight = own;
    out += 1;
    // Answered first: the agent may run the words as its next prompt, which this turn now waits for.
    void answeredSignal.then(() => decide("indeterminate"));
    const done = send(`/${support.command} ${guidance}`).then(
      () => decide("indeterminate"),
      () => decide(own.verdict === null && open() ? "refused" : "indeterminate"),
    ).finally(() => {
      out -= 1;
      if (flight === own) flight = null;
    });
    return { outcome, done };
  };

  return {
    get steered() { return steered || out > 0; },
    swallow(chunk) {
      const own = flight;
      const verdict = own ? support.answer(chunk) : null;
      if (!own || !verdict) return false;
      if (own.verdict === null) {
        own.verdict = verdict;
        own.decide(verdict === "refused" ? "refused" : open() ? "steered" : "indeterminate");
      }
      return true;
    },
    steer(text) {
      const started = previous.then(() => start(text));
      previous = started.then((one) => one.done);
      return started.then((one) => one.outcome);
    },
    promptAnswered() {
      answered = true;
      markAnswered();
      return out > 0 ? previous : null;
    },
  };
}

/** `send` carries one extension request. A JSON-RPC error (it has a numeric `code`) proves the agent kept nothing; anything
 * else, a timeout included, may have been delivered. */
export function acpRequestSteering(running: () => boolean, send: (text: string, images?: readonly AcpImageBlock[]) => Promise<unknown>): AcpTurnSteering {
  let previous: Promise<unknown> = Promise.resolve();
  let out = 0;
  let steered = false;
  const one = async (text: string, images?: readonly AcpImageBlock[]): Promise<SteerOutcome> => {
    const guidance = text.trim();
    if (!guidance || !running()) return "refused";
    out += 1;
    try {
      const answer = await send(guidance, images) as { outcome?: unknown } | null;
      if (answer?.outcome === "promptRequired") return "refused";
      steered = true;
      return "steered";
    } catch (error) {
      if (typeof (error as { code?: unknown } | null)?.code === "number") return "refused";
      steered = true;
      return "indeterminate";
    } finally {
      out -= 1;
    }
  };
  return {
    get steered() { return steered || out > 0; },
    swallow: () => false,
    steer(text, images) {
      const outcome = previous.then(() => one(text, images));
      previous = outcome;
      return outcome;
    },
    promptAnswered: () => null,
  };
}

/** `send` carries one `session/prompt` and settles when the agent answers it, at the end of the run. A steer is reported as
 * steered once it is sent: the agent gives no earlier answer. */
export function acpPromptSteering(running: () => boolean, send: (text: string, images?: readonly AcpImageBlock[]) => Promise<unknown>): AcpTurnSteering {
  let answered = false;
  const pending = new Set<Promise<unknown>>();
  const steering: AcpTurnSteering = {
    replies: [],
    steered: false,
    swallow: () => false,
    async steer(text, images) {
      const guidance = text.trim();
      // A steered prompt keeps the turn running after the turn's own prompt answered, so another steer can join it
      // until the last one settles.
      if (!guidance || !running() || (answered && pending.size === 0)) return "refused";
      steering.steered = true;
      const sent = send(guidance, images).then(
        (reply) => { steering.replies!.push(reply); },
        (error) => { steering.failure ??= error; (steering.failures ??= []).push(error); },
      ).finally(() => pending.delete(sent));
      pending.add(sent);
      return "steered";
    },
    promptAnswered() {
      answered = true;
      if (!pending.size) return null;
      return (async () => {
        // Steers added while these are awaited extend the turn, so drain until none is left.
        while (pending.size) await Promise.all(pending);
      })();
    },
  };
  return steering;
}

/** The replies that decide a turn: its own, then each steer's, without those that only report the message was taken in. */
export function turnAnswers(support: AcpSteerSupport | undefined, result: any, replies: readonly unknown[] = []): any[] {
  const folded = support && "folded" in support ? support.folded : undefined;
  return [result, ...replies.filter((reply) => !folded?.(reply))];
}

export interface AcpSteerIo {
  /** The turn's own prompt is out, nothing stopped it, and the session is live. */
  open(): boolean;
  commands(): ReadonlySet<string> | undefined;
  initializeResult(): any;
  env: Record<string, string | undefined>;
  prompt(text: string, images?: readonly AcpImageBlock[]): Promise<unknown>;
  extension(method: string, text: string, images?: readonly AcpImageBlock[]): Promise<unknown>;
}

export function turnSteering(support: AcpSteerSupport, io: AcpSteerIo): AcpTurnSteering {
  if ("kind" in support && support.kind === "request") {
    return acpRequestSteering(() => io.open() && support.supported(io.initializeResult()),
      (text, images) => io.extension(support.method, text, images));
  }
  if ("kind" in support && support.kind === "prompt") {
    const steers = () => support.supported ? support.supported(io.initializeResult())
      : support.enabled ? support.enabled(io.env) : io.initializeResult()?.agentCapabilities?._meta?.[support.capability ?? ""] === true;
    return acpPromptSteering(() => io.open() && steers(), (text, images) => io.prompt(text, images));
  }
  return acpTurnSteering(support, () => io.open() && io.commands()?.has(support.command) === true, io.prompt);
}

function sessionAdvertisesImages(initResult: unknown): boolean {
  return (initResult as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } } | null)
    ?.agentCapabilities?.promptCapabilities?.image === true;
}

export async function deliverAcpImageSteer(
  support: {
    images?: boolean;
    steer?: AcpSteerSupport;
  },
  session: { current?: { steering?: AcpTurnSteering } | null; initResult?: unknown } | undefined,
  text: string,
  images?: readonly { path: string; mime: string }[],
): Promise<SteerOutcome> {
  const steering = session?.current?.steering;
  if (!steering || !support.steer) return "refused";
  if (!images?.length) return steering.steer(text);
  if (support.images !== true || !("kind" in support.steer) || !sessionAdvertisesImages(session?.initResult)) return "refused";
  try {
    return steering.steer(text, await Promise.all(images.map(async (image) => ({
      type: "image" as const,
      data: (await readFile(image.path)).toString("base64"),
      mimeType: image.mime,
    }))));
  } catch {
    return "refused";
  }
}
