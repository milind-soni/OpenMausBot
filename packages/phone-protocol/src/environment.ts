/** Node's `process.platform` values: the server's operating system. */
export type ServerPlatform = "aix" | "android" | "cygwin" | "darwin" | "freebsd" | "haiku" | "linux" | "netbsd" | "openbsd" | "sunos" | "win32";

/** How an operator's server was installed. */
export type ServerInstall = "npx" | "global" | "docker" | "source" | "podman-service";

/** GET /.well-known/openmausbot/environment, served without auth, and the `environment` of a POST /api/auth/pair answer:
 * a saved connection checks it still reaches the same server. To a caller not signed in, an unnamed server's `label` is
 * "" (never its host name) and `platform` is left out. */
export interface EnvironmentDescriptor {
  environmentId: string;
  label: string;
  platform?: ServerPlatform;
  version: string;
  capabilities: {
    /** Pairing and sessions are available (this build). */
    remoteSessions: true;
    /** Only while the maintainer flag `features.sharedComputers` is on; otherwise absent, like a build without the feature. */
    sharedComputers?: true;
    lendingDetails?: true;
    /** A Cloud home with lending on: a lent computer may open the device link and lend its internet connection. */
    deviceLink?: true;
    /** A personal Cloud home with lending on: a lent computer may lend its Chrome to the bots here. Never a team Cloud. */
    myChromeLink?: true;
    /** The same: the app on the person's computer says how it is and hears what the bots here ask of it
     * (POST /api/shared-computers/asks). */
    computerAsks?: true;
    /** A lent computer may say it takes run_command's timeout_seconds; only then does this server send it. */
    commandTimeouts?: true;
    /** A lent computer may say it runs a command for up to 900 seconds; only then does this server ask it for more than 240. */
    longCommands?: true;
    /** A lent computer may say it takes edit_file, append_file and delete_file; only then does this server send them. */
    fileEdits?: true;
    /** A lent computer may say it runs several actions at once (never two on its screen); only then does this server send it more than one. */
    parallelJobs?: true;
    /** A lent computer may say it runs the MCP servers saved here that run on it (mcp_tools, mcp_call). Never a team Cloud. */
    lentMcp?: true;
    /** A person's own OMB Cloud home. */
    cloudHome?: true;
    /** A team's Cloud home: `label` is the team's name. */
    cloudTeam?: true;
    /** A Cloud home, or a server one person owns, that takes the one-time move from that person's computer: by-row chats,
     * the manifest, the chats and credentials checks, and lines its owner wrote there stamped as the owner's. Whether a
     * session is that person, /api/auth/session says (`own`). */
    move?: 1;
    /** A person's own Cloud home, or a desktop's own server, that moves one bot back to where it came from: a returning
     * hold, the arrival that makes it live there, and a hold that lapses (server/bot-moves.ts). */
    moveBack?: 1;
    /** A computer's own server, or a server one person owns, while nobody else can sign in there: it holds and takes one
     * bot moving between that person's places (the place states of POST /api/bot-moves/:bot, GET
     * /api/bot-moves/:bot/size, and a bot made held from a `place-s…` or `computer-…` place). 2, from a computer's own
     * server: a hold another computer asks for lapses there too, and two moves never take one bot. */
    botMove?: 1 | 2;
    /** The Git project a bot works in can go along when it moves to or from here (/api/bot-moves/:bot/code…). */
    botCode?: 1;
    /** One person's own place (their Cloud, or a server or computer nobody else signs in to) that takes the link its
     * owner's other places make to it, and holds several such links at once (server/bot-link/protocol.ts, level 3). */
    botLink?: 3;
    /** A person's own Cloud home that mints a one-time pairing for one of its owner's servers (POST /api/bot-link/pair with `invite`),
     * which only that server can use, once, to pair as a server. */
    botLinkInvite?: 1;
    /** A server of one person's own that its owner's app can ask to link My Cloud itself (PUT /api/bot-link/dial). */
    botLinkDial?: 1;
    /** A server or Cloud of one person's own whose owner can let their other places run commands there
     * (GET and PUT /api/bot-link/commands). */
    botLinkCommands?: 1;
    /** Who can update the server: the desktop app that runs it, or the operator. */
    selfUpdate: "desktop-managed" | "operator";
    /** For an operator's server: how it was installed, so a client offers the update command that fits it. */
    install?: ServerInstall;
    /** `openmausbot`, or `serve` with a way in, started this server in a terminal and shows its sign-in code there.
     * Security: it says how the server was started, never whether a code is open. */
    terminalStart?: true;
    /** Whether /pair offers "sign in with your email" (an allow-list is set). */
    emailSignIn?: boolean;
    /** The phone app may sign in here by emailed code: POST /api/auth/email/app-verify with platform `ios` or `android` and no Origin. */
    phoneEmail?: 1;
    /** GET /api/threads/:id/job answers, long-polled (the headless CLI needs it). */
    jobs: true;
    /** What MausBot, the Chrome extension, may do here. Absent where it may do nothing. */
    extension?: ExtensionCapabilities;
  };
}

export interface ExtensionCapabilities {
  /** Browser link protocol versions: the extension connects only when its range overlaps. */
  protocol: { min: number; max: number };
  /** An older extension is told to update instead of connecting. */
  minExtensionVersion: string;
  /** Signing in through this desktop app (POST /api/auth/extension-login). Only where the desktop app runs the server. */
  login: boolean;
  /** Lending the person's Chrome to the bots here. Never on a team Cloud or a hosted workspace. */
  link: boolean;
  /** Signing in to this place by emailed code from the extension. */
  emailApp: boolean;
  /** Signing in to a hosted workspace from the extension. */
  hostedApp: boolean;
  /** This place trusts MausBot's extension ID, so a code MausBot redeems here is bound to its copy (its gate, its removal).
   * The desktop asks for a Cloud's grant only where this is true. Absent from older places. */
  bind?: boolean;
}
