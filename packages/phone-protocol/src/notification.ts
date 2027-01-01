/** The notification wire shape: what the harness decides is worth
 * interrupting someone for, emitted as the `notify` live frame. */
export type NotifyKind =
  | "approval"
  | "question"
  | "done"
  | "routine-failed"
  | "routine-deferred"
  | "turn-failed"
  /** A run failed, stalled or could not start and no Chief of Staff was
   * there to take it: the person is the one who has to look. */
  | "incident"
  /** A bot asked the person to sign in to a website themselves
   * (request_sign_in): it waits on their hands, at the place it works. */
  | "sign-in"
  /** A bot asked the person for a password or key on a secure card (request_credential): its work rests on them until
   * they save it or say no. */
  | "secret"
  /** A delegated request settled and the coordinator auto-resumed the person's
   * own conversation with the results; both are internal, so without this it
   * sits silent until the resume's first token. A teammate's own step in a
   * longer chain sends none: nothing there waits on the person. */
  | "delegation-settled"
  /** A bot's settled room reply tagged the person (`@you` or their profile name). Rooms only. On a Team Cloud also
   * a teammate tagged by name, or a message a bot passed on to them, with `forPerson`. */
  | "mention"
  /** The workspace crossed its monthly spend warning or reached its cap.
   * Sent to admins only, at most once per month for each. */
  | "spend"
  /** The main agent's brief has something new that needs the person, or a
   * meeting prep or reminder it posted with no AI turn. Personal installs only. */
  | "brief"
  /** A bot posted a suggestion card of its own accord; `urgent` when its time is near. */
  | "suggestion"
  /** Something a bot watches in a connected app: `body` is the message's own title, which may
   * quote a few words of what the other side wrote, such as an email's subject; never the rest of it or a prepared
   * reply. `urgent` when it is told at once, absent on a roundup or a follow-up. */
  | "watch"
  /** A wait a bot set up (wait_until) fired: what it was waiting for happened. */
  | "wait"
  /** Something OpenMausBot changed on its own that the person hears about
   * once: a tool turned off for the bots it doesn't start for. */
  | "notice";

export interface Notification {
  kind: NotifyKind;
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  body: string;
  /** Original live permission card. A rerouted banner must only open its destination. */
  denial?: { threadId: string; requestId: string; messageId: string };
  /** The bot's stored profile image, when it has one; clients show it as
   * the OS notification's icon so every banner carries its bot's face. */
  avatarUrl?: string;
  /** The room this came out of, when the bot was speaking in one. Routing
   * already works off `threadId` alone; this is what lets a client say which
   * room, and stack a room's banners together instead of under the bot. */
  groupId?: string;
  /** On a Team Cloud, the one person this is for (their person key): a teammate tagged by name, or the person a bot
   * passed a message to. It reaches nobody else, an admin included. */
  forPerson?: string;
  /** On a `done`: the report of a scheduled routine run, not a reply in a chat. Clients may let the person keep these
   * while chat replies stay quiet. Absent from older servers and from the saved feed. */
  routine?: true;
  /** On a `done` of a routine: the line the person wrote for its phone push. On a `watch`: its `body`, for the push of a
   * phone that registered `watch: true`. */
  pushLine?: string;
  /** On a `suggestion` whose time is near: due today, due tomorrow, or two plans that clash. On a `watch` told at once: `true`.
   * Absent from the saved feed. */
  urgent?: "today" | "tomorrow" | "clash" | boolean;
}

/** A `Notification` as the feed stores it: the live `notify` frame and `GET /api/notifications` carry the same entry. */
export interface NotificationLogEntry extends Notification {
  id: string;
  at: number;
  read: boolean;
}
