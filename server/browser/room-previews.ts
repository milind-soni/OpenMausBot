import type { TurnOwner } from "../turn-resources.ts";

type Target = { botId: string; audience: `room:${string}`; session: string };
type Source = Target & { capture(): Promise<{ png: string; format: "jpeg" }> };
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

  async frame(current: Current, target: Target) {
    const source = this.#source(current, target);
    if (!source) return null;
    let pending = this.#pending.get(source);
    if (!pending) {
      pending = source.capture().catch(() => null).finally(() => this.#pending.delete(source));
      this.#pending.set(source, pending);
    }
    const frame = await pending;
    if (!frame || this.#source(current, target) !== source) return null;
    return { png: frame.png, format: frame.format };
  }
}
