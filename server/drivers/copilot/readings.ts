// What this server knows about the GitHub account of one GitHub Copilot engine. Every check starts the person's CLI, so all
// who ask share one answer until it is too old.
import { describeSpawnFailure, execCliBoxed } from "../../procs.ts";
import type { AccountReading } from "./account.ts";
import { BRIDGE_ENV, bridgeArgs, COPILOT_DRIVER, errandFailure, findCopilot, type Env } from "./cli.ts";
import { asBridgeError, copilotError, within, type BridgeError, type CopilotFailure } from "./sdk.ts";

const SIGNED_IN_FOR_MS = 5 * 60_000;
const SIGNED_OUT_FOR_MS = 60_000;
/** A check that failed, or could not list the models, says little: it is asked again soon. */
const UNPROVEN_FOR_MS = 15_000;
/** The engine process gives up by itself before this, and says why. */
const CHECK_MS = 55_000;
/** A `copilot` on PATH may never answer, as VS Code's shim does not. */
const STATUS_WAIT_MS = 3_000;
/** The same once the last answer no longer counts, so that "Check again" does not end with it. */
const NEW_ANSWER_WAIT_MS = 8_000;

export type Outcome = { reading: AccountReading; error?: undefined } | { error: BridgeError; reading?: undefined };

export function checkAccount(cli: string, env: Env, allowEnv: readonly string[]): Promise<AccountReading> {
  return new Promise((resolve, reject) => {
    let args: string[];
    try {
      args = bridgeArgs(findCopilot(cli, env), ["probe"]);
    } catch (error) {
      reject(copilotError("missing_cli", describeSpawnFailure(error as NodeJS.ErrnoException, cli).message));
      return;
    }
    execCliBoxed(process.execPath, args, { env: { ...env, ...BRIDGE_ENV }, timeout: CHECK_MS, box: { engine: COPILOT_DRIVER, allowEnv } }, (error, stdout, stderr) => {
      try {
        if (!error) return resolve(JSON.parse(stdout) as AccountReading);
      } catch {}
      const told = errandFailure(stderr);
      reject(told
        ? copilotError(told.failure as CopilotFailure, told.said)
        : copilotError(error?.killed ? "timed_out" : "other", "GitHub Copilot did not say which account it uses."));
    });
  });
}

/** Whether a turn could run. Only a clear answer says it could not: after any other, the turn reports the real problem. */
export function canRun({ reading }: Outcome): boolean {
  return !reading || reading.models !== undefined || (reading.signedIn && !reading.noCopilot);
}

function goodFor({ reading }: Outcome): number {
  if (!reading) return UNPROVEN_FOR_MS;
  if (!reading.signedIn || reading.noCopilot) return SIGNED_OUT_FOR_MS;
  return reading.unlisted ? UNPROVEN_FOR_MS : SIGNED_IN_FOR_MS;
}

export class AccountReadings {
  readonly #check: (env: Env) => Promise<AccountReading>;
  readonly #savedLogins: (env: Env) => string;
  #logins: string | undefined;
  /** Raised when no earlier answer counts any more. A time would not do: on Windows two moments can share one. */
  #generation = 0;
  #last: { outcome: Outcome; at: number; generation: number } | null = null;
  #running: { outcome: Promise<Outcome>; at: number; generation: number } | null = null;

  /** `savedLogins`: another value than at the last read means another account. */
  constructor(check: (env: Env) => Promise<AccountReading>, savedLogins: (env: Env) => string) {
    this.#check = check;
    this.#savedLogins = savedLogins;
  }

  /** The newest answer, however old. */
  get last(): Outcome | null {
    return this.#last?.outcome ?? null;
  }

  /** The account may have changed: whoever asks next gets a new check, or one made in the last `keptMs`. */
  forget(keptMs = 0): void {
    const newest = this.#running ?? this.#last;
    if (!newest || Date.now() - newest.at >= keptMs) this.#generation += 1;
  }

  read(env: Env, maxAgeMs = Infinity): Promise<Outcome> {
    const logins = this.#savedLogins(env);
    if (logins !== this.#logins) this.forget();
    this.#logins = logins;
    const generation = this.#generation;
    const last = this.#last;
    if (last?.generation === generation && Date.now() - last.at < Math.min(maxAgeMs, goodFor(last.outcome))) return Promise.resolve(last.outcome);
    if (this.#running?.generation === generation) return this.#running.outcome;
    const outcome = this.#check(env).then((reading): Outcome => ({ reading }), (error: unknown): Outcome => ({ error: asBridgeError(error) }))
      .then((answer) => {
        if (this.#running?.generation === generation) this.#running = null;
        // A check from before a sign-in may end after the one that followed it.
        if (!this.#last || this.#last.generation <= generation) this.#last = { outcome: answer, at: Date.now(), generation };
        return answer;
      });
    this.#running = { outcome, at: Date.now(), generation };
    return outcome;
  }

  /** The answer when it comes in time for a status read, else the last one; null when there is none yet. */
  soon(env: Env): Promise<Outcome | null> {
    const answer = this.read(env);
    return within(answer, this.#last && this.#last.generation !== this.#generation ? NEW_ANSWER_WAIT_MS : STATUS_WAIT_MS, "").catch(() => this.last);
  }
}
