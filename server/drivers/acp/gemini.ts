// Gemini CLI (`gemini --acp`). Retired from the default fleet: since 2026-06-18 Google serves the
// Gemini CLI only to enterprise licences (consumer tiers route through Antigravity); opt in with
// {"instances": {"gemini": {"driver": "geminiAgent"}}} in config.json. Remaining auth: GEMINI_API_KEY,
// Vertex, or an enterprise Code Assist licence. Untested against a live CLI: the flag and auth ids
// follow the published Gemini CLI ACP contract.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { userHome } from "../../env-path.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";

const nonBlank = (value: string | undefined): boolean => Boolean(value?.trim());

/** Signed in by a key the instance names, or by the Google sign-in Gemini CLI stored itself. Security: the CLI's
 * sign-in file is only looked for, never opened: its tokens are the CLI's alone. */
export function geminiIsAuthenticated(env: Record<string, string | undefined>): boolean {
  return nonBlank(env.GEMINI_API_KEY) || nonBlank(env.GOOGLE_API_KEY) || geminiStoredSignIn(env);
}

const geminiStoredSignIn = (env: Record<string, string | undefined>): boolean => existsSync(join(userHome(env), ".gemini", "oauth_creds.json"));

/** The ACP auth method a session sends: a key method only when its key is set, else the Google sign-in the CLI stored
 * itself, and none at all when there is neither, so a turn never starts the CLI's browser sign-in. */
export function geminiAuthMethod(methods: Array<{ id?: string }>, env: Record<string, string | undefined>): string | null {
  const ids = methods.map((method) => method.id).filter((id): id is string => typeof id === "string");
  const wanted = nonBlank(env.GEMINI_API_KEY) ? "gemini-api-key" : nonBlank(env.GOOGLE_API_KEY) ? "vertex-ai" : geminiStoredSignIn(env) ? "oauth-personal" : null;
  return wanted !== null && ids.includes(wanted) ? wanted : null;
}

/** `--approval-mode auto_edit` approves edits, `--yolo` everything; Gemini has no automatic reviewer, so Auto stays Ask. */
export function geminiApprovalArgs(fullAuto: boolean, approvalMode: string | undefined): string[] {
  if (fullAuto) return ["--yolo"];
  if (approvalMode === "edits") return ["--approval-mode", "auto_edit"];
  return [];
}

const support: AcpSupport = {
  driverKind: "geminiAgent",
  displayName: "Gemini",
  models: {
    default: "gemini-2.5-pro",
    options: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ],
  },
  defaultCli: "gemini",
  nativeSource: "gemini.acp",
  loginNote:
    "Gemini CLI needs a GEMINI_API_KEY, a Vertex AI setup, or an enterprise Code Assist login — consumer Google logins stopped working on 2026-06-18 (use the Antigravity engine for those accounts)",
  install: {
    command: {
      darwin: "npm install -g @google/gemini-cli",
      linux: "npm install -g @google/gemini-cli",
      win32: "npm install -g @google/gemini-cli",
    },
    npmPackage: "@google/gemini-cli",
    needsNode: true,
    docsUrl: "https://github.com/google-gemini/gemini-cli",
  },

  // --acp is stable; --experimental-acp still works but warns.
  spawnArgs: (config, turn) => ["--acp", ...geminiApprovalArgs(config.fullAuto, turn.approvalMode), ...(turn.model ? ["-m", turn.model] : [])],
  credentialEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],

  pickAuthMethod: geminiAuthMethod,
  authFailure: "continue",

  isAuthenticated: geminiIsAuthenticated,

  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const GeminiAgentDriver = createAcpDriver(support);
