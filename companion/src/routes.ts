// What a paired device may ask for. Default deny: a route the harness adds
// later stays closed to phones until it is listed here.

export interface Denial {
  status: number;
  error: string;
}

export interface RouteRequest {
  path: string;
  method: string;
  authenticated: boolean;
}

export function isSpeechRegistration(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/speech\/devices\/(?:begin|finish|status|challenge|confirm)$/.test(path);
}

export function isNativeConsentRoute(method: string, path: string): boolean {
  return (method === "POST" && /^\/api\/bots\/[\w-]+\/(?:speech|point-destination)$/.test(path)) ||
    ((method === "GET" || method === "POST") && /^\/api\/groups\/[\w-]+\/speech$/.test(path));
}

/** The one companion route that crosses into full interactive desktop control. */
export const CLOUD_DESKTOP_JOIN_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/computer\/join$/,
} as const;

/** A POST whose response is file bytes: a `.json` document must not go through
 * the JSON scrub and come back as different bytes. */
export const MESSAGE_FILE_ROUTE = {
  method: "POST",
  path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/,
} as const;

export const CLOUD_DESKTOP_CONTROL_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/computer\/(?:control|screenshot|viewer-close)$/,
} as const;

/** A separate grant from the cloud desktop: a cloud desktop is a disposable VM,
 * a bot's browser is normally signed into the person's real accounts. */
export const BROWSER_LIVE_ROUTE = {
  method: "GET",
  path: /^\/api\/bots\/[\w-]+\/browser\/live$/,
} as const;

export const BROWSER_ACTION_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/browser\/action$/,
} as const;

/** Stills of the isolated browsers a room's bots use: the same grant as watching a bot's browser. */
export const ROOM_BROWSER_PREVIEWS_ROUTE = {
  method: "GET",
  path: /^\/api\/groups\/[\w-]+\/browser-previews(?:\/[\w-]+\/[\w-]+)?$/,
} as const;

/** The harness grants it only while a person holds that bot's computer. */
export const LOCAL_VM_JOIN_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/local-computer\/join$/,
} as const;

/** A still of a bot's Local VM; its lifecycle stays on the host. */
export const LOCAL_VM_SCREENSHOT_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/local-computer\/screenshot$/,
} as const;

/** A bot's cloud or VPS computer: start, sleep, reset (remove), and the cloud computer's restart or replace. */
export const CLOUD_COMPUTER_LIFECYCLE_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/computer\/(?:provision|sleep|remove|recovery)$/,
} as const;

/** A set-aside cloud computer: a live link to its desktop, or taking it back as the bot's own. */
export const SET_ASIDE_COMPUTER_ROUTE = {
  method: "POST",
  path: /^\/api\/computers\/boxes\/[\w-]{1,80}\/(?:open|take-back)$/,
} as const;

export function isCloudDesktopJoin(method: string, path: string): boolean {
  return method === CLOUD_DESKTOP_JOIN_ROUTE.method && CLOUD_DESKTOP_JOIN_ROUTE.path.test(path);
}

export function isMessageFileDownload(method: string, path: string): boolean {
  return method === MESSAGE_FILE_ROUTE.method && MESSAGE_FILE_ROUTE.path.test(path);
}

/** Needs the device's computer-access capability, not just a token. */
export function isCloudDesktopAccess(method: string, path: string): boolean {
  return isCloudDesktopJoin(method, path)
    || (method === CLOUD_DESKTOP_CONTROL_ROUTE.method && CLOUD_DESKTOP_CONTROL_ROUTE.path.test(path))
    || (method === LOCAL_VM_SCREENSHOT_ROUTE.method && LOCAL_VM_SCREENSHOT_ROUTE.path.test(path))
    || (method === LOCAL_VM_JOIN_ROUTE.method && LOCAL_VM_JOIN_ROUTE.path.test(path))
    || (method === CLOUD_COMPUTER_LIFECYCLE_ROUTE.method && CLOUD_COMPUTER_LIFECYCLE_ROUTE.path.test(path))
    || (method === SET_ASIDE_COMPUTER_ROUTE.method && SET_ASIDE_COMPUTER_ROUTE.path.test(path));
}

/** Watching and driving are one permission: seeing a logged-in session is
 * already past the line. */
export function isBrowserControlAccess(method: string, path: string): boolean {
  return (method === BROWSER_LIVE_ROUTE.method && BROWSER_LIVE_ROUTE.path.test(path))
    || (method === BROWSER_ACTION_ROUTE.method && BROWSER_ACTION_ROUTE.path.test(path))
    || (method === ROOM_BROWSER_PREVIEWS_ROUTE.method && ROOM_BROWSER_PREVIEWS_ROUTE.path.test(path));
}

/** A Vault item's own route: the store names every item with randomUUID(). */
const VAULT_ITEM = (collection: string) =>
  new RegExp(`^\\/api\\/${collection}\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);

/** Every request the iOS app makes, and nothing else. Paths arrive undecoded
 * and are anchored at both ends, so an encoded traversal fails to match. */
const ALLOWED: ReadonlyArray<{ method: string; path: RegExp }> = [
  // Configured-or-not booleans, never keys.
  { method: "GET", path: /^\/api\/config$/ },
  // The harness takes only provider keys from a paired device; every other setting stays on the host.
  { method: "PUT", path: /^\/api\/config$/ },
  { method: "POST", path: /^\/api\/keys\/test$/ },
  { method: "GET", path: /^\/api\/events$/ },
  { method: "GET", path: /^\/api\/instances$/ },
  // The harness refuses it while any Claude turn runs. Instance ids may carry
  // dots, so a dots-only segment is refused outright.
  { method: "POST", path: /^\/api\/instances\/(?!\.+\/)[\w.-]+\/claude-update$/ },
  // The engine's own CLI from its fixed npm package or pinned build: the request names an engine, never a command or path.
  { method: "POST", path: /^\/api\/instances\/(?!\.+\/)[\w.-]+\/install$/ },
  // Engine sign-in. The harness refuses browser-based methods from a paired device. Dots-only ids are refused as above.
  { method: "POST", path: /^\/api\/instances\/(?!\.+\/)[\w.-]+\/auth\/(?:start|complete|cancel|sign-out)$/ },
  { method: "GET", path: /^\/api\/instances\/(?!\.+\/)[\w.-]+\/auth\/status$/ },
  // Engine accounts and servers. The harness keeps a command, CLI path, folder or headers on the host, sends a saved
  // token only to the address it was entered for, takes plain http only to the computer itself, and looks for Ollama
  // only there.
  { method: "GET", path: /^\/api\/instances\/(?:hidden|ollama)$/ },
  { method: "POST", path: /^\/api\/instances\/(?:claude-accounts|chatgpt-accounts|antigravity-accounts|openai-compat|claude-endpoint|codex-endpoint|claude-bedrock)$/ },
  { method: "PATCH", path: /^\/api\/instances\/(?!\.+\/)[\w.-]+\/(?:claude-endpoint|codex-endpoint|claude-bedrock)$/ },
  // Rename, hide or show; remove an added account or server.
  { method: "PATCH", path: /^\/api\/instances\/(?!\.+$)[\w.-]+$/ },
  { method: "DELETE", path: /^\/api\/instances\/(?!\.+$)[\w.-]+$/ },
  { method: "GET", path: /^\/api\/team-map$/ },
  // Pause or wake one bot, a department or every bot, and stop the work bots are doing now: reversible, and the
  // harness names only bots and departments that exist here. The Starter Cloud's awake picker is not a computer's.
  { method: "GET", path: /^\/api\/paused$/ },
  { method: "POST", path: /^\/api\/paused$/ },
  { method: "POST", path: /^\/api\/turns\/stop$/ },
  // Sidecar-owned: the proxy answers it locally.
  { method: "GET", path: /^\/api\/companion\/endpoints$/ },

  { method: "GET", path: /^\/api\/bots$/ },
  { method: "POST", path: /^\/api\/bots$/ },
  // Read-only starting points for a new bot: names, descriptions and skill names, never a file.
  { method: "GET", path: /^\/api\/bot-presets$/ },
  // Settings › Bots on a phone: remove a saved preset (the harness refuses an organization's), read the New bot defaults
  // (saved through PUT /api/config, which checks them), and the person's own away-email switch on a Team Cloud.
  { method: "DELETE", path: /^\/api\/bot-presets\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/bot-defaults$/ },
  { method: "GET", path: /^\/api\/me\/away-emails$/ },
  { method: "PUT", path: /^\/api\/me\/away-emails$/ },
  // A bot's access: how many tools its last turn listed, the app tools a grant can name, copying one bot's app access to
  // others (each target must be one the device may edit; Undo restores exactly what the copy changed), and on a Team
  // Cloud who a bot reports to (the handler lets an Admin or the bot's current owner change it).
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/tool-budget$/ },
  { method: "GET", path: /^\/api\/connectors\/tools$/ },
  { method: "POST", path: /^\/api\/bots\/access\/bulk-(?:apply|undo)$/ },
  { method: "PUT", path: /^\/api\/bots\/[\w-]+\/reports-to$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+$/ },
  // The desktop's own delete. A paired phone can remove one bot it can see,
  // including through a public tunnel. The harness still refuses the default bot.
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+$/ },
  // Display order only; the harness accepts just the bots the device can see.
  { method: "PUT", path: /^\/api\/bots\/order$/ },
  // Can only file visible bots; cannot alter execution policy.
  { method: "POST", path: /^\/api\/sidebar-sections$/ },
  // Renames a department: the handler takes only a name.
  { method: "PATCH", path: /^\/api\/sidebar-sections$/ },
  // Display order only; the harness accepts just the departments the device can see.
  { method: "PUT", path: /^\/api\/sidebar-sections\/order$/ },
  // A department's people, colour, defaults for new bots and the workspace's coordination, as the desktop's Team map sets
  // them: each through the handler's own schema, and new bots still pass a paired device's bot guard.
  { method: "GET", path: /^\/api\/sidebar-sections\/meta$/ },
  { method: "PUT", path: /^\/api\/sidebar-sections\/(?:members|defaults|color|coordination)$/ },
  // Deleting a department keeps its bots; the handler refuses it while a computer is assigned to it.
  { method: "DELETE", path: /^\/api\/sidebar-sections$/ },
  // The brief every bot of a department reads: text only, capped by the handler.
  { method: "GET", path: /^\/api\/section-context$/ },
  { method: "PUT", path: /^\/api\/section-context$/ },
  // Whether bots' notes for the department wait for approval: one switch.
  { method: "PUT", path: /^\/api\/team-memory\/review$/ },
  // Opens (or makes) a department's room with that department's bots; the handler refuses a department the device cannot see.
  { method: "POST", path: /^\/api\/groups\/default$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages$/ },
  // Next-message suggestions for a conversation the caller reads and may write in, and whether they are on
  // (routes/suggested-reply.ts).
  { method: "POST", path: /^\/api\/suggested-reply$/ },
  { method: "GET", path: /^\/api\/suggested-reply$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/respond$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  // A burst card's rows and its buttons (Run, Cancel, Retry, Edit): the handler answers only whoever may answer that chat's cards.
  { method: "GET", path: /^\/api\/bursts\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/bursts\/[\w-]+\/(?:run|cancel|retry|edit)$/ },
  // A check-back line's Cancel; the handler refuses a line whose turn already started.
  { method: "POST", path: /^\/api\/check-backs\/[\w-]+\/cancel$/ },
  // The Don't of the line "I'll tell you when they answer.": closes that one follow and nothing else.
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/app-follows\/[\w-]+\/stop$/ },
  // The apps bots watch: the list, start and stop. The handler takes only the owner or an admin.
  { method: "GET", path: /^\/api\/app-watch$/ },
  { method: "POST", path: /^\/api\/app-watch$/ },
  { method: "POST", path: /^\/api\/app-watch\/[\w-]+\/stop$/ },
  // Forget the steps a reply saved; the handler takes one bot's one recipe id.
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/saved-steps\/[\w-]+$/ },
  // Save or send a Gmail draft card, and save a draft block. Send runs through the bot's own Gmail connection, behind the
  // Rules and the bot's app permissions, and only when the card's draft still matches Gmail's.
  { method: "POST", path: /^\/api\/email-draft$/ },
  { method: "POST", path: /^\/api\/draft-block$/ },
  // Put back the files one finished turn changed (or undo that): only that turn's own kept copies, only while the bot is idle.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/turns\/[\w-]+\/put-back-files$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/queue\/reorder$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/read$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/always-allow$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  // A credential value crosses only as an HPKE envelope, bound to the
  // authenticated device and the exact pending card.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/provide$/ },
  // A typed custom secret: the harness checks thread visibility and that only
  // the conversation's own person may answer it.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/save$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/compact$/ },
  // The engine's count of one conversation's context, and a new session that keeps every message.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/context$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/start-fresh$/ },
  // Conversation folders and their order: a name and an emoji, never settings, transcripts or a working folder.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/projects$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/projects\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/projects\/[\w-]+$/ },
  // Set me up under a new bot's greeting and the x on its chip: no more than a typed /setup.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/setup-request$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/setup-request$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  // Read-only conversation paging, title search, unread counts and single-thread fetch: narrowed to the same bots and
  // conversations GET /api/bots already shows, carrying the same conversation fields and no transcripts.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/threads(?:\/(?!follow-model$)[\w-]+)?$/ },
  // Fork from a message and Rename with AI: the owner's own conversations, never a room's, and no settings.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/title$/ },
  // /btw: a tool-free answer on the chat's own engine that never joins its transcript, kept only in memory.
  { method: "POST", path: /^\/api\/side-question$/ },
  { method: "DELETE", path: /^\/api\/side-question\/[\w-]+$/ },
  // Read-only: no settings, no transcript.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/overview$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/memory\/capacity$/ },
  // Read-only: whether upkeep is on, its last runs' counts and what they learned, and which model it ran on.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/memory\/upkeep$/ },
  // The bot's memory, as the owner's Cloud phone has it: the harness keeps every file inside the bot's memory folder,
  // refuses links and checks the hash it was shown. Deleting a file stays on the host.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/memory$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/memory\/file$/ },
  { method: "PUT", path: /^\/api\/bots\/[\w-]+\/memory\/file$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/memory\/journal$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/memory\/journal\/[\w-]+\/revert$/ },
  // Saved command permissions: an exact command in one folder, less than Full access, which a phone may already choose.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/command-allowlist$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/command-allowlist$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/command-allowlist\/[\w-]+$/ },
  // Read-only: no settings reachable through it.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/activity$/ },
  // Names and on/off only.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/mcp-servers$/ },
  // MCP servers: list, test, switch and sign in to them, and add one reached by URL. The harness answers a paired
  // device with each server's name, switch, sign-in state and address origin, never a command, arguments, headers
  // or an address's path, and refuses it a server that runs a program on the host and any Vault key.
  // An edit by URL is refused by the harness when it would carry a saved header, client secret or Vault pointer to a new
  // address, or drop what the phone was not shown. Import stays on the host.
  { method: "GET", path: /^\/api\/mcp\/servers$/ },
  { method: "POST", path: /^\/api\/mcp\/servers$/ },
  { method: "PATCH", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}$/ },
  { method: "POST", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}\/(?:test|sign-in)$/ },
  { method: "DELETE", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}\/sign-in$/ },
  { method: "GET", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}\/sign-in\/[0-9a-f-]{36}$/ },
  { method: "POST", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}\/sign-in\/[0-9a-f-]{36}$/ },
  { method: "PUT", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}$/ },
  { method: "DELETE", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}$/ },
  { method: "POST", path: /^\/api\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}\/sign-out$/ },
  // Built-in app connections with a password. Each takes the person's own new secret and sends it only to the host they
  // typed (a mailbox) or to a fixed one (iCloud CalDAV, api.telegram.org, Google); no answer carries a secret back. Changing a saved mailbox's outgoing server, which can
  // reuse its saved password at a new host, and checking a Postiz key against an address the phone names stay on the host.
  { method: "GET", path: /^\/api\/email$/ },
  { method: "POST", path: /^\/api\/email\/accounts$/ },
  { method: "DELETE", path: /^\/api\/email\/accounts\/[^/]{3,960}$/ },
  { method: "POST", path: /^\/api\/email\/accounts\/[^/]{3,960}\/test$/ },
  { method: "GET", path: /^\/api\/icloud-calendar$/ },
  { method: "POST", path: /^\/api\/icloud-calendar$/ },
  { method: "DELETE", path: /^\/api\/icloud-calendar$/ },
  { method: "GET", path: /^\/api\/telegram$/ },
  { method: "POST", path: /^\/api\/telegram$/ },
  { method: "DELETE", path: /^\/api\/telegram$/ },
  { method: "GET", path: /^\/api\/mcp\/google$/ },
  { method: "PUT", path: /^\/api\/mcp\/google$/ },
  { method: "DELETE", path: /^\/api\/mcp\/google$/ },
  { method: "POST", path: /^\/api\/mcp\/google\/check$/ },
  { method: "GET", path: /^\/api\/x\/status$/ },
  // Postiz: its status, a check of the saved key at the saved address, and disconnecting. The key itself is a phone key.
  { method: "GET", path: /^\/api\/postiz$/ },
  { method: "DELETE", path: /^\/api\/postiz$/ },
  { method: "POST", path: /^\/api\/postiz\/check$/ },
  // A bot's skills: switch one, remove one, import from a GitHub or skills.sh link (they land off), or write a command.
  // The harness refuses a folder upload from a paired device; reading a skill's text stays on the host.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/skills$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/skills$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/skills\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/skills\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/skill-template$/ },
  // Use one of a bot's skills on every bot of the person's, or take it off all of them (the harness checks whose bots).
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/skills\/[a-z0-9-]+\/all-bots$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/skills\/[a-z0-9-]+\/all-bots$/ },
  // Duplicate: the harness copies the bot with the desktop's own rules, never wider than its source.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/duplicate$/ },
  // /refine: review this conversation now and update the bot's learned skills.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/skill-review$/ },
  // Settings history and undoing an instructions change: the harness undoes SOUL.md rows only, against the revision
  // the phone read.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/history$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/history\/rollback$/ },
  // A hosted bot's Slack management link: identifiers and an https address on the organisation's Admin, never a credential.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/slack-management$/ },
  // Which Composio user's connected apps this computer uses, in the person's own Composio project: ids, app names and
  // counts, never an account record or token. Switching and refreshing change only that choice. Signing in with Composio
  // hands back a personal key, so it stays on the computer.
  { method: "GET", path: /^\/api\/connectors\/composio-users$/ },
  { method: "POST", path: /^\/api\/connectors\/composio-users$/ },
  { method: "POST", path: /^\/api\/connectors\/composio-users\/refresh$/ },
  { method: "GET", path: /^\/api\/connectors\/composio-users\/organizations$/ },
  { method: "POST", path: /^\/api\/connectors\/composio-users\/organizations$/ },
  // The VPS servers' computers and their state, read-only. Adding a server needs an SSH key and removing a computer runs
  // docker over SSH, so both stay on the computer.
  { method: "GET", path: /^\/api\/computers\/vps$/ },
  // Both behind the device's computer-access grant. The phone asks first in the desktop's words; the harness refuses a
  // team computer, a busy lifecycle and a turn that is running. The Local VM's lifecycle stays on the computer.
  CLOUD_COMPUTER_LIFECYCLE_ROUTE,
  SET_ASIDE_COMPUTER_ROUTE,
  // Remote teammates: list, check, remove, and add one with its address and the other server's bot key. Security: the
  // key goes only to the address typed with it, and the phone asks first in the desktop's words; no answer carries it.
  { method: "GET", path: /^\/api\/remote-teammates$/ },
  { method: "POST", path: /^\/api\/remote-teammates$/ },
  { method: "POST", path: /^\/api\/remote-teammates\/[0-9a-f-]{36}\/check$/ },
  { method: "DELETE", path: /^\/api\/remote-teammates\/[0-9a-f-]{36}$/ },
  // Image and video settings: the provider and model lists, and a key check that answers with a verdict only. The keys are
  // sent only to the provider's own address (or the custom address already saved); the choice is saved through PUT
  // /api/config, which takes only those fields from a paired device.
  { method: "GET", path: /^\/api\/images\/(?:openrouter|modelgo)-models$/ },
  { method: "POST", path: /^\/api\/images\/test$/ },
  { method: "GET", path: /^\/api\/videos\/models$/ },
  { method: "POST", path: /^\/api\/videos\/test$/ },
  // Templates: browse the community library, the organization's library and a Team Cloud's own, and add one as new bots. The
  // harness narrows both imports for a paired device: a library template or GitHub link only, never a folder of this computer,
  // a backup, a working folder or a visibility. Publishing and exporting stay closed.
  { method: "GET", path: /^\/api\/team-library\/catalog$/ },
  { method: "GET", path: /^\/api\/team-library\/teams\/[a-z0-9][a-z0-9-]*$/ },
  { method: "GET", path: /^\/api\/share\/library$/ },
  { method: "POST", path: /^\/api\/share\/import$/ },
  { method: "POST", path: /^\/api\/teams\/import$/ },
  { method: "GET", path: /^\/api\/org-library$/ },
  { method: "POST", path: /^\/api\/org-library\/add$/ },
  // Read-only: what the model sees, as the desktop's prompt preview shows it.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/system-prompt$/ },
  // The Bot API: on, off and a new key. The harness answers with the key once, on the answer that made it, and lets
  // only someone who can edit the bot change it. Making the key act as the owner stays on the host.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/bot-api$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/bot-api$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/bot-api\/new-key$/ },
  // Adding library skills to a bot: the harness takes only names already in the library. The library's own list,
  // its skills' text and imports stay on the host.
  { method: "PUT", path: /^\/api\/bots\/[\w-]+\/skills-library$/ },
  // Skill Burgers: list them, read one's inputs to run it, and remove one the harness says this person may change.
  // Saving, renaming, editing steps and run history stay on the host. A name never holds an encoded slash.
  { method: "GET", path: /^\/api\/skill-burgers$/ },
  { method: "GET", path: /^\/api\/skill-burgers\/[a-z0-9]+(?:-[a-z0-9]+)*$/ },
  { method: "DELETE", path: /^\/api\/skill-burgers\/[a-z0-9]+(?:-[a-z0-9]+)*$/ },
  // Read-only: a few requests a bot's new chat offers, written from what the bot is.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/quick-actions$/ },
  // The bot's Data, read-only: the sheet and tables, a page of rows (a POST
  // only for its body), a chart card's picture. Running SQL stays on the host.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/data$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/data\/page$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/data\/cards\/c_\d+\/image$/ },
  // Team memory edits are content, not execution policy. The section rides as
  // a query string.
  { method: "GET", path: /^\/api\/team-memory$/ },
  { method: "POST", path: /^\/api\/team-memory$/ },
  { method: "PATCH", path: /^\/api\/team-memory\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/team-memory\/[\w-]+$/ },
  // The Vault: names, sites and who may use each item; answers never carry a
  // secret's value or a login's password (summarizeSecret/summarizeLogin).
  // An item is named by its UUID, so the password-manager routes beside them
  // (/api/logins/1password, /api/logins/bitwarden) stay closed.
  { method: "GET", path: /^\/api\/vault$/ },
  { method: "POST", path: /^\/api\/vault\/secrets$/ },
  { method: "PATCH", path: VAULT_ITEM("vault\\/secrets") },
  { method: "DELETE", path: VAULT_ITEM("vault\\/secrets") },
  // Masked words: their labels and bots, and adding one. Revealing or unmasking one answers or frees a masked value, so
  // it stays at the owner's seat (server/routes/vault-masked.ts).
  { method: "GET", path: /^\/api\/vault\/masked$/ },
  { method: "POST", path: /^\/api\/vault\/masked\/words$/ },
  { method: "POST", path: /^\/api\/logins$/ },
  { method: "PATCH", path: VAULT_ITEM("logins") },
  { method: "DELETE", path: VAULT_ITEM("logins") },
  // What the bots added to About me, and taking one of those lines out of it.
  { method: "GET", path: /^\/api\/profile\/learned$/ },
  { method: "POST", path: /^\/api\/profile\/learned\/[\w-]+\/remove$/ },
  // A bot's signed-in sites: site names and counts, never a cookie or stored
  // value; signing out of one, or all. The harness refuses a paired device a
  // browser profile's list, which is the desktop's Settings.
  { method: "GET", path: /^\/api\/browser-sites$/ },
  { method: "POST", path: /^\/api\/browser-sites\/sign-out$/ },
  // The harness rejects fields outside identity, soul (byte-capped), avatar,
  // notifications and voice preferences.
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/profile$/ },
  // The harness validates the live catalog and refuses changes mid-turn.
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/model$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/avatar\/generate$/ },
  // The proxy applies a second, per-device capability check.
  CLOUD_DESKTOP_JOIN_ROUTE,

  CLOUD_DESKTOP_CONTROL_ROUTE,
  // Behind a second per-device capability check in the proxy.
  BROWSER_LIVE_ROUTE,
  BROWSER_ACTION_ROUTE,
  // Behind the computer-access capability, like the cloud desktop.
  LOCAL_VM_SCREENSHOT_ROUTE,
  // Behind the same capability, while a person holds the computer.
  LOCAL_VM_JOIN_ROUTE,
  { method: "POST", path: /^\/api\/groups$/ },
  // Rename, mark read and change members. The harness refuses a paired device a room's working folder, its
  // responder and its audience floor.
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+$/ },
  // Skip room setup; the harness refuses a paired device the working folder that finishing it can name.
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/setup$/ },
  // Hold or release one member: ends that member's turn only.
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/holds$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/interrupt$/ },
  { method: "DELETE", path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/read$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/threads\/summary$/ },
  // A room meeting (routes/room-meeting.ts): start one, keep it open, say the person is speaking, end it and read who
  // has work waiting. The harness takes beat, hearing, end and open items only from whoever started it, with the client id it
  // started with, and refuses a second meeting while one is open in the room. Answering its blockers stays
  // with the computer.
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/meetings$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/meetings\/[\w-]+\/(?:beat|hearing|end)$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/meetings\/[\w-]+\/open-items$/ },
  // A room's own actions: delete (the harness refuses a working room), the shared order (only rooms the device sees), and
  // a fork from one of its finished messages. The browser stills are behind the device's browser grant.
  { method: "DELETE", path: /^\/api\/groups\/(?!order$)[\w-]+$/ },
  { method: "PUT", path: /^\/api\/groups\/order$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  ROOM_BROWSER_PREVIEWS_ROUTE,

  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/goals$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/tool$/ },
  // An app row's document is transcript data, scoped to its thread. `rpc` reaches only the app's own MCP
  // server, under the bot's tool selection and approval rules; `context` is bounded text.
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/app(?:\/download)?$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/apps\/[\w-]+\/rpc$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/apps\/[\w-]+\/context$/ },
  // Device proof has no personal owner. Only a server session may save a page from a phone.
  { method: "GET", path: /^\/api\/local-apps$/ },
  { method: "GET", path: /^\/api\/local-apps\/la_[A-Za-z0-9_-]{16}\/app$/ },
  { method: "GET", path: /^\/api\/published-apps$/ },
  // An "Only you" page opened from the phone: a one-time link for that page alone (the server answers it to the owner only).
  { method: "POST", path: /^\/api\/published-pages\/[a-z0-9]{20,63}\/open$/ },
  // The widgets bots pinned for the home screen, and removing one from the phone; the server lists only what this
  // viewer may see and removes only for someone who may edit the bot.
  { method: "GET", path: /^\/api\/home-widgets$/ },
  { method: "DELETE", path: /^\/api\/home-widgets\/hw[A-Za-z0-9]{6,32}$/ },
  MESSAGE_FILE_ROUTE,
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/export$/ },
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/respond$/ },
  { method: "GET", path: /^\/api\/search$/ },

  // Upload is image-only and capped by the harness; GET is a single generated
  // filename, never a path.
  { method: "POST", path: /^\/api\/attachments$/ },
  // The harness honors Range on voice notes so a phone player can seek.
  { method: "GET", path: /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp|mp3|wav)$/i },
  // Discarding a file before it is sent. The harness records which device uploaded each file and deletes only that
  // device's own, and only while no message uses it.
  { method: "DELETE", path: /^\/api\/attachments\/[\w-]+\.[A-Za-z0-9]{1,10}$/ },
  // Raw upload, capped and stored under a generated filename by the harness.
  { method: "POST", path: /^\/api\/files$/ },
  // Settings → Storage's Attachments: how full the store is, and the desktop's clear, which the phone confirms in the
  // desktop's words. The harness removes only chat attachments over 10 minutes old, never bot or profile pictures, the
  // banner or files routines use, and answers counts and sizes only.
  { method: "GET", path: /^\/api\/attachment-storage$/ },
  { method: "POST", path: /^\/api\/attachment-storage$/ },

  // Never expose or mutate the workspace ElevenLabs key.
  { method: "GET", path: /^\/api\/tts\/voices$/ },
  { method: "POST", path: /^\/api\/tts\/prepare$/ },
  { method: "POST", path: /^\/api\/tts\/speak$/ },
  { method: "GET", path: /^\/api\/tts\/voice-memo$/ },
  { method: "POST", path: /^\/api\/tts\/voice-memo$/ },

  // The phone holds its own WebRTC audio; the Mac creates the session, so the
  // key never leaves it.
  { method: "POST", path: /^\/api\/live\/session$/ },
  { method: "POST", path: /^\/api\/live\/call\/end$/ },
  { method: "GET", path: /^\/api\/live\/call$/ },
  { method: "PATCH", path: /^\/api\/live\/settings$/ },
  // A Gemini call the phone runs itself reports to the harness here; the harness checks the call's own session token.
  { method: "POST", path: /^\/api\/live\/relay$/ },
  // A rung phone answers its ring (answered, declined, missed); the harness keys it to this phone and 404s anything else.
  { method: "POST", path: /^\/api\/live\/ring\/[\w-]{1,120}$/ },

  // The phone's own apps as bot tools: it registers, long-polls for jobs, leases and answers them.
  { method: "PUT", path: /^\/api\/phones\/self$/ },
  { method: "GET", path: /^\/api\/phones\/self$/ },
  { method: "DELETE", path: /^\/api\/phones\/self$/ },
  { method: "GET", path: /^\/api\/phones\/self\/jobs$/ },
  { method: "POST", path: /^\/api\/phones\/self\/jobs\/[\w-]+\/(?:lease|result)$/ },
  // The notifications an Android phone shares for its owner's bots to search, and wiping them; its own, never another phone's.
  { method: "POST", path: /^\/api\/phones\/self\/notifications$/ },
  { method: "DELETE", path: /^\/api\/phones\/self\/notifications$/ },
  // The phone's closed-app alert registration: its own device token, never another phone's.
  { method: "PUT", path: /^\/api\/push\/device$/ },
  { method: "GET", path: /^\/api\/push\/device$/ },
  { method: "DELETE", path: /^\/api\/push\/device$/ },
  { method: "PUT", path: /^\/api\/push\/presence$/ },
  { method: "PUT", path: /^\/api\/push\/activity$/ },
  { method: "GET", path: /^\/api\/push\/activity$/ },
  { method: "DELETE", path: /^\/api\/push\/activity$/ },

  // The viewer's own inbox: the harness lists and marks only the lines this viewer sees.
  { method: "GET", path: /^\/api\/inbox(?:\/count)?$/ },
  { method: "POST", path: /^\/api\/inbox\/read-all$/ },
  { method: "POST", path: /^\/api\/inbox\/[\w-]+\/(?:read|unread|done)$/ },

  // The notification history and its read marks, as the harness lists them for this viewer. Clearing the history stays on
  // the computer.
  { method: "GET", path: /^\/api\/notifications$/ },
  { method: "POST", path: /^\/api\/notifications\/read-all$/ },
  { method: "POST", path: /^\/api\/notifications\/[\w-]+\/read$/ },
  // The project's public announcement cards and release notes; the harness fetches them itself, from a fixed address.
  { method: "GET", path: /^\/api\/announcements$/ },

  // The harness records only the owner's activation; a guest's is answered and
  // dropped.
  { method: "POST", path: /^\/api\/presence\/active$/ },

  { method: "GET", path: /^\/api\/workflows(?:\/decisions|\/weekly|\/[\w-]+(?:\/(?:results|context|review-policy))?)?$/ },
  { method: "POST", path: /^\/api\/workflows(?:\/(?:import-cohort|propose-experiment|compare-campaigns|batch|start-batch|retry-failed|stop-batch|compare-models|use-model|preview-merge|merge|keep-weekly|try-example|install-example|prepare-copy|import-copy|test-copy|snooze-decision)|\/[\w-]+\/(?:outcomes|lessons|discard-lesson|compare|apply-lesson|undo-lesson|change-memory|resolve-source|clear-source|prepare-finding|share-finding|set-review|revoke-review|flag-review|draft-setup|try-setup|activate))?$/ },
  { method: "GET", path: /^\/api\/routines$/ },
  { method: "POST", path: /^\/api\/routines$/ },
  { method: "PATCH", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/run$/ },
  { method: "POST", path: /^\/api\/routine-runs\/[\w-]+\/(?:cancel|seen)$/ },
  // The stopped turn's "Continue when your limit resets": a one-time automation in an existing
  // conversation, less than POST /api/routines already allows.
  { method: "POST", path: /^\/api\/limit-resets\/continue$/ },
  // Each engine's usage limit (how full, when it resets), for the phone's model chip and AI providers page.
  // Read-only; releasing a hold or moving an automation past a reset stays with the host.
  { method: "GET", path: /^\/api\/limit-resets$/ },
  // Scheduled calls (the calendar's Call kind): list, schedule, change and delete, as routines above. The harness takes
  // no attachments from a paired phone, since an attachment names a file on the host.
  { method: "GET", path: /^\/api\/calendar-calls$/ },
  { method: "POST", path: /^\/api\/calendar-calls$/ },
  { method: "PATCH", path: /^\/api\/calendar-calls\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/calendar-calls\/[\w-]+$/ },
  // Webhooks, as the owner has them in the desktop's own editor: list, make one, pause or edit, test, replace the address
  // and delete. The handler takes only that editor's fields from a paired phone. Making one or replacing its address
  // answers with the address once; the stored address (GET /api/webhooks/:id/address) stays on the computer.
  { method: "GET", path: /^\/api\/webhooks$/ },
  { method: "POST", path: /^\/api\/webhooks$/ },
  { method: "PATCH", path: /^\/api\/webhooks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/webhooks\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/webhooks\/[\w-]+\/(?:test|rotate)$/ },
  // App-event automations: list, make one, pause or resume, edit, test and delete, as routines above. The handler offers
  // only apps the chosen bot may use; the events list holds app and event names, account aliases and config field names.
  // Resyncing every automation with the connected-apps service stays on the computer.
  { method: "GET", path: /^\/api\/app-triggers$/ },
  { method: "POST", path: /^\/api\/app-triggers$/ },
  { method: "GET", path: /^\/api\/app-triggers\/events$/ },
  { method: "PATCH", path: /^\/api\/app-triggers\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/app-triggers\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/app-triggers\/[\w-]+\/test$/ },
  // Guided GitHub and Slack trigger recipes: the recipe list, and making one (a paused webhook or app-event automation
  // the server builds from the recipe; a webhook's address answers once, as making a webhook does).
  { method: "GET", path: /^\/api\/trigger-recipes$/ },
  { method: "POST", path: /^\/api\/trigger-recipes$/ },
  // The owner's private automation folders: read them, and move one automation in or out (names only, no automation changes).
  { method: "GET", path: /^\/api\/automation-folders$/ },
  { method: "POST", path: /^\/api\/automation-folders$/ },
  // Tokens and estimated cost by bot, and the owner's spending caps. Traces, which hold conversation text, and the
  // CSV export stay on the computer.
  { method: "GET", path: /^\/api\/usage$/ },
  { method: "GET", path: /^\/api\/usage\/insights$/ },
  { method: "PUT", path: /^\/api\/usage\/caps$/ },
  // Each subscription's 5-hour and weekly window, as the desktop's plan meter reads them. Read-only.
  { method: "GET", path: /^\/api\/plan-usage$/ },
  // The OpenRouter models the decision model may use, for the phone's AI behaviour page. Read-only; testing a key stays
  // on the computer.
  { method: "GET", path: /^\/api\/decider\/models$/ },
  // The owner's GitHub sign-in for bots' git and pull requests, as the desktop's Apps row: its state, GitHub's device code
  // (typed on github.com), a pasted token, cancel and sign out. No answer carries a token; the person's own GitHub CLI
  // sign-in is only ever read.
  { method: "GET", path: /^\/api\/github\/sign-in$/ },
  { method: "POST", path: /^\/api\/github\/sign-in\/(?:start|cancel|token|sign-out)$/ },

  // Opaque ids and aliases only. Account removal is allowed (the handler proves
  // ownership first); the whole-service DELETE stays with the host.
  { method: "GET", path: /^\/api\/connectors\/catalog$/ },
  { method: "GET", path: /^\/api\/connectors\/connected$/ },
  { method: "GET", path: /^\/api\/connectors$/ },
  { method: "POST", path: /^\/api\/connectors\/[\w-]+\/authorize$/ },
  { method: "DELETE", path: /^\/api\/connectors\/[\w-]+\/accounts\/[\w-]+$/ },
  // Scoped to one pending card: poll, resume or dismiss it.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/(?:authorize|resume|dismiss)$/ },
  // Decline or retry only: a remote client never claims it stored a host
  // credential.
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  // Nothing secret crosses this route, only "done" or "cancel".
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/(?:done|cancel)$/ },
];

/** Sent by the companion itself, never a device: not in ALLOWED, so a phone is
 * refused, and the harness accepts them only with the relay token or from
 * loopback. `device-revoked` ends the Live call an unpaired phone holds. */
const COMPANION_NOTICES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/api\/live\/device-revoked$/ },
];

export function isCompanionNotice(method: string, path: string): boolean {
  return COMPANION_NOTICES.some((route) => route.method === method && route.path.test(path));
}

/** Denied either way; these get a sentence instead of a 404. First match wins. */
const EXPLAINED: ReadonlyArray<{ path: RegExp; error: string }> = [
  {
    path: /^\/api\/(companion|devices)(\/|$)/,
    // Losing the phone must not mean losing the ability to lock it out.
    error: "Remote access settings are managed on the host computer",
  },
  { path: /^\/api\/config$/, error: "this setting is changed on your computer" },
  { path: /^\/api\/local-computer(\/|$)/, error: "the Local VM is set up on your computer" },
  {
    // The stored address holds its secret: the computer shows it, a phone sees it only when it is made or replaced.
    path: /^\/api\/webhooks(\/|$)/,
    error: "webhooks are set up on your computer",
  },
  { path: /^\/api\/connectors(\/|$)/, error: "connected apps are set up on your computer" },
  {
    path: /^\/api\/routines(\/|$)/,
    error: "this routine operation is only available on your computer",
  },
  { path: /^\/api\/teams(\/|$)/, error: "teams are imported and exported on your computer" },
];

/** Default deny: anything not listed is "no route", so a stolen token cannot
 * map the API. */
export function denyReason({ path, method, authenticated }: RouteRequest): Denial | null {
  // Pairing is the one thing a device does before it has a credential.
  if (method === "POST" && path === "/api/pair") return null;
  // Liveness is open too: the first thing anyone curls when pairing fails, and
  // it discloses nothing a port scan would not.
  if (method === "GET" && path === "/api/health") return null;

  if (!authenticated) {
    return { status: 401, error: "pair this device from Remote access settings on the host computer" };
  }

  if (isNativeConsentRoute(method, path)) return null;
  if (ALLOWED.some((route) => route.method === method && route.path.test(path))) return null;

  if (method === "POST" && path === "/api/local-apps") return { status: 403, error: "Saving an app requires a personal session." };
  const explained = EXPLAINED.find((family) => family.path.test(path));
  if (explained) return { status: 403, error: explained.error };

  // "No route" rather than "not allowed", so a stolen token cannot enumerate
  // the API.
  return { status: 404, error: `no route: ${method} ${path}` };
}
