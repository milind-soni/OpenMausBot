import type { EnvironmentDescriptor } from "./environment.ts";
import type { CompanionEndpoint, PairingE2EDescriptor } from "./pairing-link.ts";
import type { DepartmentMetaSnapshot } from "./departments.ts";
import type { BotQueuedMessages, ComputerHelpRef, GroupTask, WireBot, WireGroup, WireMessage, WireTask } from "./wire.ts";

/** The encrypted-link descriptor a paired phone is sent. `routes: "local"` restricts it to Wi-Fi and Tailscale; absent
 * means any route. */
export interface CompanionE2EDescriptor extends PairingE2EDescriptor {
  routes?: "any" | "local";
}

/** GET /api/companion/endpoints, and the body of a `companion.endpoints` frame: where a paired phone may connect. */
export interface CompanionEndpointsSnapshot {
  serverName: string;
  endpoints: CompanionEndpoint[];
  /** The desktop app's or server's release version (x.y.z, maybe with a suffix); absent from older versions. */
  version?: string;
  e2e?: CompanionE2EDescriptor;
  /** A desktop's companion only. `botSettings`: its harness takes a bot's access and settings fields from a paired phone
   * (`PHONE_BOT_FIELDS`), at this level; absent from older versions, which refuse them.
   * `threads`: it opens forks, Rename with AI and /btw side questions to a paired phone.
   * `notices`: it lets a paired phone read the notification history and the announcements.
   * `agentCards`: it opens the agent cards' burst, check-back, saved-steps, draft and put-back-files routes to a paired phone.
   * `botDepth`: a level. 1: it opens a bot's settings history and undo, the prompt preview, the Bot API, adding library skills and Skill Burgers to them.
   * 2: also using one of a bot's skills on every bot (`/api/bots/:id/skills/:name/all-bots`) and /refine (`POST /api/bots/:id/skill-review`).
   * `ownerSettings`: it takes a room's responder, turns and working folder (`PAIRED_DEVICE_GROUP_PATCH_FIELDS`), reads and clears a bot's
   * signed-in sites, edits About me and the lines bots added to it, and sets the privacy and optional-feature switches of its Settings.
   * `githubSignIn`: it lets a paired phone read and change the owner's GitHub sign-in (`/api/github/sign-in`).
   * `storage`: it lets a paired phone read the attachments store's size and clear it (`/api/attachment-storage`).
   * `integrations`: it reads a hosted bot's Slack link, the Composio users and the VPS computers, switches Composio's user or organization, and sets the image and video providers and models.
   * `automations`: a level. 1: it opens scheduled calls (`/api/calendar-calls`, without attachments) to a paired phone.
   * 2: also making an app-event automation (`POST /api/app-triggers`, `GET /api/app-triggers/events`).
   * 3: also webhooks: list, make, pause or edit, test, replace the address and delete, with the desktop editor's fields only.
   * 4: also the guided GitHub and Slack trigger recipes (`/api/trigger-recipes`) and the owner's automation folders (`/api/automation-folders`).
   * `botAccess`: it opens a bot's tool budget, the connected apps' tools, copying one bot's app access to others with undo (`/api/bots/access/bulk-apply`, `bulk-undo`) and `PUT /api/bots/:id/reports-to`.
   * `botLifecycle`: it duplicates a bot for a paired phone (`POST /api/bots/:id/duplicate`) and takes `chiefOfStaff` from it.
   * `ring`: its bots can ring a paired phone that turned on Let bots call me (`ringToken`, `call` in `/api/push/device`'s
   * `kinds`), and it takes the phone's answer at `POST /api/live/ring/:id`.
   * `templates`: it lists the template libraries and adds a library template as new bots (`/api/team-library`, `/api/org-library`, `/api/share/import`, `/api/teams/import`), never publishing one.
   * `planUsage`: each subscription's 5-hour and weekly window (`GET /api/plan-usage`) is open to a paired phone.
   * `vault`: a level. 2: it lists masked words and adds one (`GET /api/vault/masked`, `POST /api/vault/masked/words`); revealing
   * or unmasking stays at the computer. Absent or 1: only the Vault's secrets and logins.
   * `pause`: it pauses and wakes a bot, a department or every bot (`GET`/`POST /api/paused`) and stops the work bots are doing now
   * (`POST /api/turns/stop`) for a paired phone.
   * `roomMeetings`: it opens a room's voice meeting to a paired phone: start, keep open, hearing, end and who has work waiting
   * (`/api/groups/:id/meetings`, never the blockers' answers).
   * `rooms`: it deletes a room, saves the rooms' order, forks a room conversation from one of its messages, and shows a room's
   * bots' browser stills to a device with browser control (`DELETE /api/groups/:id`, `PUT /api/groups/order`,
   * `POST /api/groups/:id/tasks/:t/forks`, `GET /api/groups/:id/browser-previews`).
   * `roomUnread`: `POST /api/groups/:id/read` takes `{unread: true, threadId}` (`RoomReadBody`) and marks that room thread unread;
   * older versions ignore `unread` and mark it read.
   * `files`: it opens an "Only you" published page for a paired phone through a one-time link (`POST /api/published-pages/:id/open`).
   * `departments`: it opens a department's people, colour, defaults for new bots, brief and room, the workspace's coordination,
   * deleting a department and the bot-notes approval switch (`/api/sidebar-sections/meta|members|defaults|color|coordination`,
   * `DELETE /api/sidebar-sections`, `/api/section-context`, `/api/team-memory/review`, `POST /api/groups/default`).
   * `configPaths`, `keyKinds`, `botFields`: exactly what this computer takes from a paired phone. `configPaths`: the settings of
   * `PUT /api/config`, as `section.field` (`privacy.usageData`), or the bare name of a top-level setting (`computerName`). `keyKinds`: the API keys the same route saves, by the config path
   * that holds each (`openai.key`); a key is never read back. `botFields`: the fields of `PATCH /api/bots/:id`. Absent from older
   * versions: a phone then offers only what the markers above open. */
  capabilities?: {
    botSettings?: 1; threads?: 1; notices?: 1; agentCards?: 1; botDepth?: number; ownerSettings?: 1; githubSignIn?: 1; storage?: 1; integrations?: 1; automations?: number; templates?: 1; botAccess?: 1; botLifecycle?: 1; planUsage?: 1; vault?: number; pause?: 1; roomMeetings?: 1; rooms?: 1; roomUnread?: 1; files?: 1; departments?: 1; ring?: 1;
    /** 1: a phone may reorder a bot's queued messages (`PATCH /api/bots/:id/queue/reorder`). */
    composer?: 1;
    /** Built-in app connections (mailboxes, iCloud Calendar, Telegram, Google with your own app, X and Postiz keys) and MCP server edit, removal and sign-out. */
    connections?: 1;
    /** A bot's cloud or VPS computer's start, sleep, reset and recovery, set-aside cloud computers, remote teammates and a bot's browser profile. */
    computers?: 1;
    /** The phone may share its notifications with this computer (POST/DELETE /api/phones/self/notifications). */
    phoneNotifications?: 1;
    configPaths?: readonly string[]; keyKinds?: readonly string[]; botFields?: readonly string[];
  };
}

/** A paired phone. A computer's companion sends its whole record; a server or Cloud sends only the first four fields. */
export interface PairedDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  cloudDesktopAccess?: boolean;
  browserControlAccess?: boolean;
  routes?: "any" | "local";
  e2eAt?: number;
}

/** POST /api/pair's body. A computer, a server and a Cloud all accept it; fields one does not know are ignored. */
export interface PairRequest {
  /** The QR's `omb_pair_` credential or the typed code. */
  credential: string;
  deviceName: string;
  /** OS at pairing time; stored on the session for device lists. */
  platform?: "ios" | "android" | "darwin" | "win32" | "linux";
  /** Lets the same request, retried through another address within the pairing window, get the same reply. */
  pairRequestId?: string;
  /** The device token this phone already holds for this same computer. A computer removes that device as it pairs
   * the new one, so re-pairing never adds to its list; the new device starts with a fresh pairing's grants but keeps a
   * Wi-Fi-and-Tailscale-only restriction. A token it does not know changes nothing, and the reply never says which.
   * A server or Cloud ignores it. */
  replacesToken?: string;
}

/** POST /api/pair: 201 from a computer's companion, 200 from a server or Cloud. */
export interface PairResponse {
  token: string;
  device: PairedDevice;
  serverName: string;
  hosts?: string[];
  endpoints?: CompanionEndpoint[];
  e2e?: CompanionE2EDescriptor;
}

/** A signed-in session as the server describes it, never with its token. */
export interface PairedSession {
  id: string;
  label: string;
  scopes: Array<"admin" | "client">;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  email?: string;
  owner?: string;
  teamRole?: string;
  token?: true;
}

/** POST /api/auth/pair with a 12-character code, from a phone (no `cookie`). */
export interface AuthPairResponse {
  token: string;
  session: PairedSession;
  environment: EnvironmentDescriptor;
}

/** One page of a conversation, newest last. */
export interface WireMessagePage<Message = WireMessage> {
  messages: Message[];
  hasMore?: boolean;
  activeLeafId: string | null;
}

/** Whether someone holds a bot's computer, and the sign-in plea it stands for. */
export interface WireComputerControl {
  held: boolean;
  helpReason: string | null;
  help?: ComputerHelpRef;
}

/** GET /api/bots?messages=N: the fleet, each bot and room with the newest page of its selected conversation. With
 * `&tail=T&open=ID,…`, a bot not named in `open` carries only the newest T or more of those rows (`hasMore` true when
 * rows were left out), reaching back to every line a client reads from a conversation it is not showing. `&rooms=tail`
 * asks for the same of the rooms, which otherwise always carry the whole page. */
export interface BotsResponse<Message = WireMessage> {
  bots: Array<WireBot & WireMessagePage<Message>>;
  botQueuedMessages: BotQueuedMessages;
  sections: string[];
  departmentMeta?: DepartmentMetaSnapshot;
  groups: Array<WireGroup & WireMessagePage<Message>>;
  /** By bot id. */
  computerControl: Record<string, WireComputerControl>;
  /** What this place's page does when the person's other place asks: `newBot`, it makes a new bot. */
  together?: { newBot: true };
  /** The live events cursor as this snapshot was read: `GET /api/events?since=` with it carries every change after the
   * snapshot, or says `resumed: false` when it can't. With `frames=thread&replay=merged` a client
   * that sees every conversation can miss more before that happens. It gets a reply's missed text deltas as one, under
   * the last one's `eventId`, and must resume from the last event id exactly as it came, never from a `seq`. */
  cursor?: string;
  /** A Team Cloud: the person's own MausBot, where a page with no conversation to resume starts (`?own=1`). */
  home?: string;
}

/** One match in GET /api/search, in a bot's conversation (`botId`) or a room's (`groupId`). */
export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  snippet: string;
  /** Where the match starts in `snippet`, and how long it is, in UTF-16 code units. */
  matchStart: number;
  matchLength: number;
  from?: string;
  botId?: string;
  groupId?: string;
  /** The bot's or room's name. */
  name: string;
  /** The conversation's title. */
  task?: string;
  /** False for a message on a branch the conversation has left. */
  onActivePath: boolean;
}

/** GET /api/search?q=…[&threadId=…][&limit=1–100]. */
export interface SearchResponse {
  hits: SearchHit[];
}

/** One model an engine offers. */
export interface WireModelOption {
  id: string;
  label: string;
  custom?: boolean;
  provider?: string;
  effortLevels?: readonly string[];
}

/** One AI engine set up on the server, as GET /api/instances lists it: the fields a phone reads. Each entry carries more
 * that only the desktop's settings use. */
export interface WireInstance {
  instanceId: string;
  driverKind: string;
  displayName: string;
  readOnly?: boolean;
  snapshot: {
    state: "available" | "unavailable";
    /** Why it can't be used, in plain words. */
    reason?: string;
    authenticated?: boolean;
  };
  models: { default: string; options: WireModelOption[] };
  capabilities?: { images?: boolean; effortLevels?: readonly string[] };
  access?: "subscription" | "custom" | "api";
}

/** GET /api/instances. */
export interface InstancesResponse {
  instances: WireInstance[];
}

/** GET /api/auth/session for a caller on this computer with no session. */
export interface LoopbackSessionResponse {
  kind: "loopback";
  scopes: ReadonlyArray<"admin" | "client">;
  environmentId: string;
  trust?: "service";
  /** The id on this viewer's own lines, sent only where several people use the server, so the chat names the others'. */
  speaker?: string;
}

/** GET /api/auth/session for a signed-in session, a paired phone's included. Optional fields are absent, never false. */
export interface SignedInSessionResponse {
  kind: "session";
  id: string;
  label: string;
  scopes: ReadonlyArray<"admin" | "client">;
  expiresAt: number;
  via: "bearer" | "cookie" | "ticket";
  environmentId: string;
  /** Who is signed in, the same each time they sign in to this server. A device paired by code where nothing else says whose
   * it is counts as a person of its own until it is paired again. Absent: a server from before this. */
  person?: string;
  email?: string;
  owner?: string;
  hosted?: true;
  speechPortal?: true;
  speechOwner?: true;
  /** On a Cloud, what speaking from a Mac takes: nothing more for the owner on their own My Cloud, else an approved Mac.
   * Absent: a Cloud from before this. */
  speechApproval?: "none" | "mac";
  cloudHome?: true;
  /** How a team member signs in again, on a team Cloud. */
  teamSignIn?: string;
  /** The person owns this server outright. */
  own?: true;
  /** What the owner's desktop lends this server by default; only with `own`. */
  lending?: Readonly<Record<string, boolean>>;
  team?: { id: string; name: string; role: "owner" | "admin" | "member" } | null;
  /** Conversations this person opened, on a team or as a guest on a personal Cloud. */
  openedThreads?: string[];
  cloudGuest?: true;
  /** Whose reactions are this person's, where several people share the workspace. */
  reactor?: string;
  /** The id on this viewer's own lines, sent only where several people use the server, so the chat names the others'. */
  speaker?: string;
}

/** GET /api/auth/session. */
export type AuthSessionResponse = LoopbackSessionResponse | SignedInSessionResponse;

/** POST /api/bots (201): the new bot with its first conversation. */
export interface BotCreateResponse<Message = WireMessage> {
  bot: WireBot & { messages: Message[]; activeLeafId: string | null };
  /** It was made but something after that didn't take; each in plain words. */
  warnings?: string[];
  /** Made asleep: the plan's awake limit is reached. */
  paused?: true;
}

/** PATCH /api/bots/:id. */
export interface BotUpdateResponse {
  bot: WireBot;
  /** In plain words, when the change left something behind (a server computer it moved off). */
  notice?: string;
}

/** POST /api/groups (201): the new room, with no messages yet. */
export interface RoomCreateResponse<Message = WireMessage> {
  group: WireGroup & { messages: Message[] };
}

/** PATCH /api/groups/:id and PATCH /api/groups/:id/setup. */
export interface RoomUpdateResponse {
  group: WireGroup;
}

/** POST /api/bots/:id/tasks (201) and its fork, and PATCH /api/bots/:id/tasks/:threadId. */
export interface TaskResponse {
  /** The supplied replacement was applied to this conversation only. */
  replacementApplied?: true;
  bot: WireBot;
  task: WireTask;
}

/** POST /api/groups/:id/tasks (201) and its fork. */
export interface RoomTaskCreateResponse {
  group: WireGroup;
  task: GroupTask;
}

/** PATCH /api/groups/:id/tasks/:threadId. */
export interface RoomTaskUpdateResponse {
  task: GroupTask;
}
