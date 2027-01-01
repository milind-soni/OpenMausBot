// The thread a routine's script runs its tools in (host/routine-script-tools.ts): never a conversation's, so opening it
// never ends a live turn, and nobody reads it, so nothing that waits on the person may be posted there.
const PREFIX = "routine-script-";

export const scriptThreadId = (routineId: string): string => `${PREFIX}${routineId}`;

export const isScriptThread = (threadId: string): boolean => threadId.startsWith(PREFIX);

/** The routine whose script runs its tools there. */
export const scriptRoutineId = (threadId: string): string | undefined => (isScriptThread(threadId) ? threadId.slice(PREFIX.length) : undefined);

/** What a script is told when a call would fetch a file, which hands back a link the person approves each time. */
export const SCRIPT_CANNOT_FETCH = "A routine's script runs with nobody watching, so it cannot fetch this file: the app hands back a link to it that opens for anyone, and that needs the person's OK in a chat each time. Say in the routine's result which file is needed, so the person can ask for it in a chat.";

/** What a script is told when a call would wait on the person's answer in a chat. */
export const SCRIPT_CANNOT_ASK = "A routine's script runs with nobody watching, so it cannot send this: sending needs the person's OK in a chat. Return { send: { prompt } } to wake the bot, and the bot sends it in its run.";
