/** A circle of the rail: a place the window can show, by its saved id (`local` for this computer). Names, colours and
 * states only: never an address. */
export interface RailPlace {
  id: string;
  name: string;
  color: import("./cloud-buy.mjs").CloudColor | null;
  /** This computer, a Cloud of the person's own (My Cloud included), a team's Cloud, a server they connected by hand, or an
   * account signed in here with no place of its own to show. */
  kind: "computer" | "cloud" | "team" | "server" | "account";
  /** A workspace of this computer's own, by its profile id: the default one is This Mac (or This PC), offered once My Cloud
   * is home. Its circle's menu renames it, changes its colour and removes it. */
  profile?: string;
  /** A workspace of this computer's own with a name of its own (`name`), not This Mac's. */
  named?: true;
  /** It opens once this bot, in the workspace that runs now, finishes what it is doing (empty: the bot isn't named). */
  settling?: string;
  /** Its server installs a restored backup as it starts. */
  restoring?: true;
  /** With several accounts signed in here: which group it is in (a divider stands between groups). None with one account. */
  group?: string;
  /** With several accounts signed in here: the address of the account it belongs to. Only the rail's own page gets this. */
  email?: string;
  /** Its account's sign-in has ended: a click asks for the emailed code. */
  signIn?: true;
  /** False while there is nothing to open yet (a Cloud being made, with no address). */
  opens: boolean;
  active?: true;
  /** Being set up, 0 to 1 (0 while it waits for its payment). */
  progress?: number;
  /** Waiting for its payment. */
  waiting?: true;
  /** Something needs the person there: a line in that place's inbox, or a payment problem on a Cloud they own. */
  attention?: true;
  /** A server or computer of the person's own that signed in with their account. */
  server?: true;
  /** Not heard from in the last few minutes. */
  offline?: true;
  /** When the Admin last heard from it (ms). */
  lastSeenAt?: number;
  /** A server saved by hand that can't be used now, as this computer's own checks found it: why, as a code. */
  reach?: import("./place-reach.mjs").PlaceReach;
  /** Signed in, but only reachable on its own network: nothing to open from here. */
  ownNetwork?: true;
  /** Signed in and reachable, but not connected to this app yet: a click shows how to connect it. */
  pairs?: true;
  /** It runs an older release than the newest the Admin names: time to update it. */
  update?: { version: string; latest: string };
  /** Its colour is changed from the rail (a right-click on its circle): the swatch it shows, and why only its admins or a
   * sign-in may change it, if so. None for a Cloud still being made. */
  paint?: { swatch: import("./cloud-list.mjs").CloudSwatch | null; locked?: "member" | "signed-out" };
  /** A Cloud of the person's own that has ended (or stopped): it opens its own screen, never its address. */
  ended?: true;
  /** Its owner may take this Cloud off their list (it ended, or was never paid for): its menu offers Remove from list. */
  removable?: true;
  /** A server connected by hand: Remove from list forgets it on this computer (this app signs out of it there). */
  forget?: true;
  /** A server connected by hand: its menu offers Rename, a name kept on this computer only. */
  renames?: true;
  /** A server of the person's own, theirs alone by its own word, that this computer's bots may move to: its menu offers
   * Make … my home. */
  makeHome?: true;
  /** This computer (or the workspace of its own that runs now) and My Cloud: its menu offers Show bots together, checked
   * while it is on (places-together.mjs). Absent where it is not offered. */
  together?: boolean;
}
/** ＋'s choices here: buying a Cloud, pasting a server's pairing link, typing its address on this computer's Settings, and
 * a new organization on the Team plan this account pays for (absent from an older app's main). */
/** `account`: Add another account (the rail's own page runs that sign-in). */
/** `local`: a new workspace of this computer's own. */
export interface RailAddChoices { cloud: boolean; link: boolean; address: boolean; organization?: boolean; account?: boolean; local?: boolean }
/** `beside`: a place's page, which never reads the list, learns that the window's rail stands beside it. */
export interface RailState {
  places: RailPlace[];
  add: RailAddChoices;
  beside?: true;
  /** With `beside`: the rail stands as tabs in the page's top bar, not at its left edge. */
  tabs?: true;
  /** The place a click on this rail is opening, until its page has loaded; `waking` while My Cloud is being woken for it. */
  switching?: { id: string; waking?: true };
}
/** Buying another Cloud as a page sees it: what the sheet says, never the account, an address or the checkout page. */
export type AddCloudView =
  | { signedIn: false }
  | {
    signedIn: true;
    /** The person has a Cloud of their own already (else ＋ buys their first, in this computer's own sheet). */
    hasCloud: boolean;
    /** The Admin lists every Cloud of theirs (else it sells one Cloud per account). */
    supported: boolean;
    canAdd: boolean;
    blocked?: import("./cloud-account.mjs").CloudAddBlock;
    /** What may be bought, a team plan's trial as adding one starts it (see `trialUnknown`). */
    offer: import("./cloud-home.mjs").CloudOffer | null;
    /** How many Clouds of their own they have: the next one is suggested as "Cloud {count + 1}". */
    count: number;
    /** For the account a Team plan with organizations is billed to: whether a new one may be added now (else why), how many
     * it has of how many. */
    organizations?: { canAdd: boolean; blocked?: import("./cloud-list.mjs").OrganizationBlock; count: number; max: number };
    home?: { name: string; color: import("./cloud-buy.mjs").CloudColor | null };
    adding?: {
      name: string; color: import("./cloud-list.mjs").CloudSwatch | null; tier: string | null; startedAt: number;
      status: "checkout" | "setting_up" | "ready" | "problem"; progress?: number; link?: true; done?: true;
    };
  };
export declare const PROFILE_PLACE: "profile:";
/** main's own circles: each as the page sees it, plus the Cloud main acts on for it (never sent to a page). */
export declare function railPlaces(input: { saved: { environments: any[]; activeId: string }; home?: string | null; mine?: string | null; state?: unknown; offers?: (entry: any) => boolean; waiting?: (id: string) => boolean; accounts?: any[]; profiles?: Array<{ id: string; name?: string | null; color?: string | null; swatch?: string | null; active?: boolean; settling?: string }>; computerSettling?: string | null; restoring?: string | null }): Array<RailPlace & { cloudId?: string }>;
export declare function addCloudView(state: unknown, offer: import("./cloud-home.mjs").CloudOffer | null): AddCloudView;
