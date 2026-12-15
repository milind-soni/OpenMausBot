// Copy my bots to My Cloud: what main (electron/cloud-copy.mjs) tells this computer's page, and what the page may ask.
// Types only, so the page and main share them without the page reaching into main's folder.

/** What a copy did. `wereOn`: the automations that are on here and arrived switched off on My Cloud, by name
 * (`wereOnMore`: how many more); `signIns`: the tools whose sign-in stayed here; `theirs`: what was different on My Cloud
 * and was left as it is there; `filesKept`: files kept beside a different one of My Cloud's; `left`: what did not arrive;
 * `twins`: logins this computer has two of for one account (said once); `onePasswordReplaced`: My Cloud's own 1Password
 * vault and item choices, kept from a 1Password disconnected there, were replaced by this computer's. */
export interface CloudCopyDone { at: number; wereOn: string[]; wereOnMore: number; signIns: string[]; theirs: string[]; filesKept: number; left: Array<{ label: string; error: string }>;
  twins?: string[]; onePasswordReplaced?: boolean }
/** The offer; a copy under way, at its pass (`copy`, `chats`) or its check; what it did, until closed; or why it stopped. */
export type CloudCopyView =
  | { phase: "offer" }
  | { phase: "copying"; step: "copy" | "chats" | "check"; progress?: { done: number; total: number } }
  | ({ phase: "done" } & CloudCopyDone)
  | { phase: "failed"; at: number; error: string };
/** What a copy would carry now, counted. */
export interface CloudCopyPreview { bots: number; chats: number; automations: number }
/** What Settings shows of it: whether this computer's bots can be copied now, a copy under way, and the last one's outcome.
 * `held`: they can't be copied because a move that began on this computer waits. */
export interface CloudCopyState { available: boolean; running: boolean; held?: boolean; last: null | ({ ok: true } & CloudCopyDone) | { ok: false; at: number; error: string } }

/** What the copy's own parts of the page use of the desktop's bridge. `copyStart` copies now; `copyDecline` is the offer's
 * "Not now", kept for good; `copySeen` closes the outcome's line. The copy's own are absent from an older desktop. */
export interface CloudCopyBridge {
  onNotice(listener: () => void): () => void;
  openMyCloud?(): Promise<void>;
  copyState?(): Promise<CloudCopyState>;
  copyStart?(): Promise<CloudCopyState>;
  copyPreview?(): Promise<CloudCopyPreview | null>;
  copyDecline?(): Promise<CloudCopyState>;
  copySeen?(): Promise<CloudCopyState>;
}
