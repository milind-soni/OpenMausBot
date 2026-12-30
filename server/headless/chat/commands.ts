export type CommandName = "new" | "goal" | "compact" | "rename" | "archive" | "copy" | "keys" | "quit" | "setup" | "swarm";

export interface Command {
  name: CommandName;
  about: string;
  aliases?: readonly string[];
  /** It needs words after it. */
  words?: true;
  /** The server reads it from the message itself. */
  sent?: true;
  /** Group chats have no such thing. */
  bots?: true;
}

export const COMMANDS: readonly Command[] = [
  { name: "new", about: "Start a new conversation", aliases: ["clear"] },
  { name: "goal", about: "Keep working until the goal is complete", words: true },
  { name: "compact", about: "Compact context", bots: true },
  { name: "rename", about: "Rename this conversation", words: true },
  { name: "archive", about: "Archive this conversation" },
  { name: "copy", about: "Copy the last answer" },
  { name: "setup", about: "Have this bot interview you and set itself up", sent: true, bots: true },
  { name: "swarm", about: "Run many parts of a job at once, then merge the results", words: true, sent: true, bots: true },
  { name: "keys", about: "What every key does", aliases: ["help"] },
  { name: "quit", about: "Leave; your bots keep working", aliases: ["exit"] },
];

export const commandNamed = (name: string, room: boolean): Command | undefined =>
  COMMANDS.find((command) => (command.name === name || command.aliases?.includes(name)) && !(room && command.bots));

/** The chat's own command a line is, and what follows it; any other line, one that only looks like a command too, is a message. */
export function commandIn(line: string, room: boolean): { name: CommandName; words: string } | null {
  const [, name, words = ""] = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(line.trim()) ?? [];
  const command = name === undefined ? undefined : commandNamed(name.toLowerCase(), room);
  return command && !command.sent ? { name: command.name, words: words.trim() } : null;
}
