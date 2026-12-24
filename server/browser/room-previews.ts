import { isDeepStrictEqual } from "node:util";
import type { TurnOwner } from "../turn-resources.ts";

type Launch = { command: string; args?: readonly string[]; env: Record<string, string> };

export function sameBrowser(used: Launch, current: Launch | undefined): boolean {
  return isDeepStrictEqual(used, current);
}

type Target = { botId: string; audience: `room:${string}`; session: string };
/** `unchanged` says the browser the tool call used is still the one in place; a capture taken across a change is dropped. */
type Source = Target & { capture(): Promise<{ png: string; format: "jpeg" }>; unchanged?: () => boolean };
type Current = () => TurnOwner | undefined;

/** A browser tool call supplies the source. Reading a preview never creates a browser or takes a seat. */
export class RoomPreviews {
  readonly #sources = new WeakMap<TurnOwner, Source>();
  /** Viewers of one source share a capture in flight, so more viewers never queue more screenshots ahead of the bot. */
  readonly #pending = new WeakMap<Source, Promise<{ png: string; format: "jpeg" } | null>>();

  register(turn: TurnOwner, source: Source) {
    this.#sources.set(turn, source);
  }

  #source(current: Current, target: Target) {
    const turn = current();
    const source = turn && this.#sources.get(turn);
    return source && source.botId === target.botId && source.session === target.session &&
      source.audience === target.audience ? source : undefined;
  }

  available(current: Current, target: Target) {
    return Boolean(this.#source(current, target));
  }

  async #capture(source: Source) {
    if (source.unchanged && !source.unchanged()) return null;
    const frame = await source.capture();
    return !source.unchanged || source.unchanged() ? frame : null;
  }

  async frame(current: Current, target: Target) {
    const source = this.#source(current, target);
    if (!source) return null;
    let pending = this.#pending.get(source);
    if (!pending) {
      pending = this.#capture(source).catch(() => null).finally(() => this.#pending.delete(source));
      this.#pending.set(source, pending);
    }
    const frame = await pending;
    if (!frame || this.#source(current, target) !== source) return null;
    return { png: frame.png, format: frame.format };
  }
}
