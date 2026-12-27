// Copilot's own commands and skills, typed as `/name …`. Only Copilot can write out the prompt one stands for.
import type { CopilotSession } from "@microsoft/copilot-sdk";
import { BridgeError, errorText } from "./sdk.ts";

/** The built-in ones that ask the model for something; the others work the CLI's own screen. */
const PROMPTS = new Set(["review", "security-review", "research", "rubber-duck", "init"]);

async function known(session: CopilotSession, name: string): Promise<string | undefined> {
  const { commands } = await session.rpc.commands.list({ includeSkills: true, includeBuiltins: true });
  const wanted = name.toLowerCase();
  const named = commands.filter((command) => command.kind === "skill" || (command.kind === "builtin" && PROMPTS.has(command.name))).map((command) => command.name);
  if (named.includes(name)) return name;
  // A plugin's skill is `plugin:skill`, and also answers to its own name.
  const alike = named.filter((candidate) => candidate.toLowerCase() === wanted || candidate.toLowerCase().endsWith(`:${wanted}`));
  return alike.length === 1 ? alike[0] : undefined;
}

/** What to send for a message: a command's own prompt, or the message as it is. */
export async function expandCommand(session: CopilotSession, text: string): Promise<string> {
  const [, typed, input = ""] = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(text) ?? [];
  const name = typed ? await known(session, typed).catch(() => undefined) : undefined;
  if (!name) return text;
  let answer;
  try {
    answer = await session.rpc.commands.invoke({ name, input });
  } catch (error) {
    throw new BridgeError(-32000, errorText(error), { copilot: "other" });
  }
  if (answer.kind === "agent-prompt") return answer.prompt;
  // Copilot answers in words when it cannot run the command, such as one without its topic.
  const why = answer.kind === "text" ? answer.text : answer.kind === "completed" ? answer.message : undefined;
  throw new BridgeError(-32000, why || `/${name} works only in Copilot's own CLI.`, { copilot: "other" });
}
