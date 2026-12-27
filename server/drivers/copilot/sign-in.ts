// Signing GitHub Copilot in and out from Settings. The engine process runs Copilot's own sign-in and prints GitHub's page
// and the code to enter there; Copilot keeps the login, and no token passes through here.
import { isAbsolute } from "node:path";
import type { SignInOutcome } from "../../../shared/sign-in-outcome.ts";
import { outsideBoxOptions } from "../../procs.ts";
import type { DeviceSignIn } from "../device-auth.ts";
import type { SignInFailure } from "./account.ts";
import { BRIDGE_ENV, bridgeArgs, CLI_PROBLEMS, COPILOT_INSTALL, COPILOT_NAME, errandFailure, findCopilot, type Env } from "./cli.ts";
import type { AccountReadings } from "./readings.ts";
import type { CopilotFailure } from "./sdk.ts";

type Failure = SignInFailure | CopilotFailure;

/** Copilot keeps a login in the system's keychain. A Linux server has none, so there its own file has to do, readable by
 * this account only; on a computer with a person at it that is theirs to allow, which `copilot login` asks. */
const keepsInFile = () => process.platform === "linux" && process.env.OMB_DESKTOP_PARENT !== "1";

const DECLINED: Partial<Record<Failure, string>> = {
  declined: "GitHub sign-in was declined in the browser. Start sign-in again to try once more.",
  company: "Your company does not allow this sign-in. Ask whoever manages GitHub there.",
};

function failure(output: string): string {
  const word = errandFailure(output)?.failure as Failure | undefined;
  const known = word && (DECLINED[word] ?? CLI_PROBLEMS[word]);
  if (known) return known;
  switch (word) {
    case "expired": return "The GitHub sign-in code expired. Start sign-in again for a new code.";
    case "not_saved": return keepsInFile()
      ? "GitHub accepted the sign-in, but this server could not save it. Check that the .copilot folder is writable, then try again."
      : `${COPILOT_NAME} found no keychain on this computer to keep the sign-in in. Run copilot login in a terminal, which can keep it in a file instead.`;
    case "unreachable": return `${COPILOT_NAME} could not reach GitHub. Check the connection, then start sign-in again.`;
    case "not_selected": return `Signed in, but ${COPILOT_NAME} is still on the previous account. Start sign-in again.`;
    default: return `${COPILOT_NAME} sign-in did not finish. Check the connection, then try again.`;
  }
}

function failureReason(output: string): SignInOutcome {
  const word = errandFailure(output)?.failure as Failure | undefined;
  if (!word) return "exited";
  if (DECLINED[word]) return "refused";
  return word === "expired" ? "expired" : word === "timed_out" ? "timed_out" : "failed";
}

export interface CopilotSignInOptions {
  cli: string;
  readings: AccountReadings;
  /** Called once Copilot is signed in to an account, or out of one. */
  changed(): void;
}

export function copilotSignIn({ cli, readings, changed }: CopilotSignInOptions): DeviceSignIn {
  const errand = (...words: string[]) => (env: Env) => {
    const copilot = findCopilot(cli, env);
    // Windows shims can resolve to a trusted interpreter with a bot-writable script in its arguments.
    for (const path of [copilot.path, ...copilot.args.filter(isAbsolute)]) {
      outsideBoxOptions(path, { env: env as NodeJS.ProcessEnv });
    }
    return bridgeArgs(copilot, words);
  };
  const check = (env: Env) => {
    readings.forget();
    return readings.read(env);
  };
  return {
    provider: "copilot",
    product: COPILOT_NAME,
    account: "GitHub",
    homeEnv: "COPILOT_HOME",
    homeDir: ".copilot",
    cli: process.execPath,
    env: BRIDGE_ENV,
    // The CLI unpacks itself the first time an account runs it.
    startupTimeoutMs: 60_000,
    loginArgs: errand("login", ...(keepsInFile() ? ["--keep-in-file"] : [])),
    logoutArgs: errand("logout"),
    install: `Install it from Settings when this server has npm, or with ${COPILOT_INSTALL}, then try again.`,
    failure,
    failureReason,
    signedIn: async (env) => {
      const { reading } = await check(env);
      if (reading?.signedIn) changed();
      return reading?.signedIn === true;
    },
    signInState: async (env) => {
      const { reading } = await check(env);
      return !reading ? "unknown" : reading.ownLogin ? "signed-in" : "signed-out";
    },
  };
}
