// Security: the person is signed in to this server in their Chrome, so a bot of this server using that Chrome could press
// this server's own buttons as them and read what they are shown (a tenant's new keys). It never opens, reads or acts on
// a page of this server there; it may only leave one.
//
// No check before a step sees a page that moves while the step runs: a bot's own page that goes on to this server a second
// later takes the step's click with it. So a change to tenants also asks OwnPageWatch whether a bot could have made it.
import { READ_OPS, type OpName } from "../../../shared/browser-link.ts";
import type { OpClient, OpOutcome, SentOp } from "./ops.ts";

/** This server's own pages. */
export interface OwnPages {
  /** False where nothing on them needs this, as on a server without tenants. */
  kept(): boolean;
  has(url: string): boolean;
}

const LEAVES = new Set(["navigate", "close"]);

export function keepOffOwnPages(ops: OpClient, urlOf: (grant: string) => string | undefined, own: (url: string) => boolean): Pick<OpClient, "request"> {
  const refusal: OpOutcome = { ok: false, refusal: "consent-page", message: "" };
  const isOwn = (url: unknown) => typeof url === "string" && own(url);
  return {
    async request(input) {
      const at = "grant" in input.tab ? input.tab.grant : undefined;
      const here = () => at !== undefined && isOwn(urlOf(at));
      if (isOwn((input.args as { url?: unknown }).url) || (here() && !LEAVES.has(input.op))) return refusal;
      const outcome = await ops.request(input);
      // The page can have moved while the step ran, so what it says about where it ended decides.
      if (outcome.ok && input.op !== "close" && (isOwn(outcome.tab?.url) || isOwn((outcome.value as { url?: unknown } | null)?.url) || here())) return refusal;
      return outcome;
    },
  };
}

/** How long after a bot's tab was on an own page a change may still come from there. */
const DOUBT_MS = 10_000;
/** How long a change waits for the steps running when it arrives: as long as one that may press can take (dispatch.ts,
 * `remaining`), so a bot at work elsewhere holds a change up but has none refused. One that runs on even so may have
 * pressed here: `type` presses key by key, long before its answer, and nothing promises that a move is told sooner. */
export const SETTLE_MS = 15_000;
/** These press nothing. Every other step, also one added later, may. */
const PRESS_NOTHING: ReadonlySet<OpName> = new Set<OpName>([...READ_OPS, "open", "close", "navigate", "back", "forward", "reload", "wait", "bringToFront"]);

interface Step {
  /** fill_login types into its own login's site alone. It may run for two minutes, too long to refuse every change. */
  fillsLogin: boolean;
  ended: boolean;
  /** It is known where it left its tab. */
  placed: boolean;
  settled: Promise<void>;
}

/** Whether a change that arrives at this server could have been pressed by a bot in someone's Chrome. */
export class OwnPageWatch {
  readonly #own: OwnPages | undefined;
  readonly #now: () => number;
  readonly #settleMs: number;
  readonly #steps = new Set<Step>();
  #doubtUntil = -Infinity;

  constructor(own: OwnPages | undefined, now: () => number, settleMs = SETTLE_MS) {
    this.#own = own;
    this.#now = now;
    this.#settleMs = settleMs;
  }

  has(url: string): boolean {
    return this.#own?.kept() === true && this.#own.has(url);
  }

  /** A bot's tab is at `url`, or was until now. */
  seen(url: string): void {
    if (this.has(url)) this.#doubt(this.#now());
  }

  /** Follows a step until it is known where it left its tab. Its own answer says so; after a failure `ask` does. A lost one,
   * or no answer to `ask`, leaves that open, and open counts as an own page. */
  follow({ op, deadlineAt, outcome }: SentOp, ask: () => Promise<string | undefined>): void {
    if (PRESS_NOTHING.has(op) || !this.#own?.kept()) return;
    const step: Step = { fillsLogin: op === "fillLogin", ended: false, placed: false, settled: Promise.resolve() };
    const settle = async () => {
      const ended = await outcome;
      step.ended = true;
      if ("lost" in ended) return this.#doubt(ended.lost === "closed" ? Math.max(deadlineAt, this.#now()) : this.#now());
      const url = ended.ok && typeof ended.tab?.url === "string" ? ended.tab.url : await ask();
      if (url === undefined) return this.#doubt(this.#now());
      this.seen(url);
      step.placed = true;
    };
    step.settled = settle().finally(() => this.#steps.delete(step));
    this.#steps.add(step);
  }

  /** `tabs`: the tabs bots hold, in every Chrome lent here. */
  async mayHavePressed(tabs: () => Iterable<{ url: string }>): Promise<boolean> {
    const arrivedAt = this.#now();
    const before = [...this.#steps];
    const doubted = () => {
      for (const { url } of tabs()) this.seen(url);
      return this.#doubtUntil > arrivedAt;
    };
    if (doubted()) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(before.map((step) => step.settled)), new Promise((resolve) => { timer = setTimeout(resolve, this.#settleMs); })]);
    clearTimeout(timer);
    return doubted() || before.some((step) => !step.placed && (step.ended || !step.fillsLogin));
  }

  #doubt(since: number): void {
    this.#doubtUntil = Math.max(this.#doubtUntil, since + DOUBT_MS);
  }
}
