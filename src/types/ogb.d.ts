// The narrow bridge the Electron preload exposes. Absent in the browser.

declare global {
  type CompanyBackupEntry = Omit<import("../../electron/company-backups.mjs").CompanyBackupMetadata, "status"> & { status: "creating" | "uploading" | "completing" | "ready" | "cleanup" };
  interface CompanyBackupScheduleState {
    enabled: boolean;
    status: "off" | "waiting" | "running" | "paused" | "error";
    nextBackupAt?: number;
    lastAttemptAt?: number;
    lastBackupAt?: number;
    message?: string;
  }
  interface CompanyBackupState {
    busy: boolean;
    pendingRestore?: boolean;
    kind?: "backup" | "restore";
    progress?: import("../../electron/company-backups.mjs").CompanyBackupProgress;
    message?: string;
    lastBackupAt?: number;
    schedule?: CompanyBackupScheduleState;
  }
/** The package.json version, inlined by Vite's define at build time. */
const __APP_VERSION__: string;

  type DesktopSharedFolder = import("../../electron/computer-sharing.mjs").SharedFolder;
  type DesktopComputerSharing = import("../../electron/computer-sharing.mjs").SharingState;
  type DesktopLendingActivity = import("../../electron/computer-sharing.mjs").LendingActivityEntry;
  /** Lending this computer to one server, as the switch shows it (electron/server-lending.mjs view). `why`: what keeps it
   * from being lent there. `screen`: why its apps and screen don't work yet while it is on (screen-status.mjs). */
  type DesktopLendView =
    | { name: string; lendable: true; on: boolean; connected: boolean; paused: boolean; screen?: "starting" | "permissions" | "blocked" | "off" | "not-running" | "unsupported" }
    /** `paused`: only when this computer is lent there by the Cloud rules. `home`: the server the person's bots moved to. */
    | { name: string; lendable: false; why: "team" | "cloud" | "not-owner" | "shared" | "old" | "off" | "unreachable" | "settings"; paused?: boolean; home?: boolean };

  type WindowControlButton = "minimize" | "maximize" | "close";
  type WindowControlsLayout = {
    left: readonly WindowControlButton[];
    right: readonly WindowControlButton[];
  };
  type WindowControlsIcons = {
    minimize: string;
    maximize: string;
    restore: string;
    close: string;
  };

  type DesktopCapabilities = {
    host: {
      platform: "darwin" | "linux" | "win32" | "other";
      /** The user's home folder, for showing paths as ~/… */
      homeDir?: string;
      label: string;
      session: "x11" | "wayland" | "headless" | "unknown";
      packaged: boolean;
    };
    windowChrome: "mac-inset" | "win-caption" | "linux-csd" | "native";
    /** The page draws the window's frame: false once the person turned it off. Absent on an older app, whose window
     * draws it. */
    windowFrame?: boolean;
    /** Whether this host desktop supports toggling the custom window frame (macOS, Windows, and Linux GNOME). */
    windowFrameSupported?: boolean;
    /** Linux CSD window control placement parsed from GNOME button-layout, or default right-aligned buttons. */
    windowControlsLayout?: WindowControlsLayout;
    /** Linux CSD symbolic SVG data URIs resolved from the active GNOME icon theme (or Adwaita fallback). */
    windowControlsIcons?: WindowControlsIcons;
    screenPreview: {
      available: boolean;
      interaction: "direct" | "portal-picker" | "none";
      reasonCode?: string;
    };
    dictation: {
      available: boolean;
      engine: "apple-speech" | "windows-speech" | "fish-audio" | "none";
      onDevice: boolean;
      reasonCode?: string;
    };
    localComputer: {
      available: boolean;
      support: "supported" | "limited" | "unsupported";
      enabled: boolean;
      status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
      reasonCode?: string;
      message?: string;
      driverPath?: string;
      driverVersion?: string;
      driverSource?: "bundled" | "environment" | "user-local" | "path" | "system-package";
      session?: "x11" | "wayland" | "headless" | "unknown";
      compositor?: "gnome-mutter" | "hyprland";
      /** Set with the Wayland seat-safety block: false on a desktop that isn't Ubuntu, which may have no Xorg session. */
      ubuntuDesktop?: boolean;
    };
  };

  interface BrowserCookieSource {
    id: string;
    name: string;
    engine: "chromium" | "firefox" | "safari";
    profiles: Array<{ id: string; name: string }>;
  }

  type BrowserCookieImportResult =
    | { ok: true; site: string; imported: number; sessionOnly: number; skipped: Partial<Record<string, number>> }
    | { ok: false; reason: string };

  interface DesktopWorkspaceBounds {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface BrowserSurfaceState {
    botId: string;
    open: boolean;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward?: boolean;
    visible: boolean;
    partition?: string | null;
    profile?: string | null;
    mode?: "compact" | "expanded" | null;
    code?: "renderer-gone" | "profile-deleted" | "evicted";
  }

  interface DesktopWorkspaceState {
    contextId: string;
    open: boolean;
    status: "opening" | "ready" | "error" | "closed";
    interactive: boolean;
    code?: "load-failed" | "renderer-gone";
  }

  /** Whether the desktop is holding this computer awake for routines. */
  interface DesktopRoutineWake {
    /** the toggle */
    keepAwake: boolean;
    /** a power assertion is held right now */
    hold: boolean;
    /** "due" | "running" | "finishing" (the minute after the last work) while held; "off" | "battery" | "idle" | "stopped" otherwise */
    reason: string;
    /** the due routine's time, when the hold is for a due routine */
    at: number | null;
    onBattery: boolean;
  }
  /** Use this computer as an always-on home, as main reads it now. `available`: a packaged app, where Open at login works.
   * `awake`: held awake on power, let sleep on battery, or off. `updates`: how an update arrives with nobody at the computer. */
  interface AlwaysOnHomeState {
    available: boolean;
    on: boolean;
    platform: string;
    openAtLogin: boolean;
    awake: "holding" | "battery" | "off";
    updates: "by-itself" | "restart" | "package" | "none";
  }
  interface DesktopRemoteClientState {
    active: boolean;
    endpoint?: string;
    serverName?: string;
    deviceId?: string;
  }

  interface Window {
    /** The Point and ask input's own bridge (electron/point-preload.cjs). */
    pointCard?: import("../../shared/point-and-ask").PointCardBridge;
    ogb?: {
      platform: NodeJS.Platform;
      /** Point and ask's captures in the foreground on the local page or the owner's My Cloud. */
      pointCaptures?: import("../../shared/point-and-ask").PointCapturesBridge;
      softwareRendering?: boolean;
      /** Main-process alarm for reconnects while Chromium throttles hidden windows. */
      retryDelay?(ms: number): Promise<void>;
      /** This app's own version, and whether this page is this app's own: false on a server added in the Server menu,
       * whose page carries that server's version. Absent in desktop builds before it. */
      app?: { version: string; ownPage: boolean; ownHomePage?: boolean };
      organization?: import("../../electron/managed-desktop.mjs").ManagedDesktopBridge;
      cloudAccount?: import("../../electron/cloud-account.mjs").CloudAccountBridge;
      accounts?: import("../../electron/cloud-account.mjs").AccountsBridge;
      accountSheet?: import("../../electron/cloud-account.mjs").AccountSheetBridge;
      /** Either page in this app: the one-time move's line (on its way, what arrived, coming home). */
      cloudSendPage?: import("../../electron/cloud-send.mjs").CloudSendPageBridge;
      /** This computer's page only: bots in two places, and the one tap that brings them together on one (electron/two-places.mjs). */
      twoPlaces?: {
        state(): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        accept(key: string): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        dismiss(key: string): Promise<{ suggest: import("../lib/two-places").TwoPlacesSuggestion | null }>;
        onChanged(callback: () => void): () => void;
      };
      /** This computer's page: one bot moved to a server of the person's own (electron/place-move-main.mjs). */
      placeMove?: import("../lib/place-move").PlaceMoveBridge;
      /** This computer's page and My Cloud's own page: the other one's bots in this sidebar (electron/places-together.mjs). */
      placesTogether?: import("../../electron/places-together.mjs").PlacesTogetherBridge;
      /** Settings on the person's own Cloud: the plan, read only. */
      cloudPlan?: import("../../electron/cloud-account.mjs").CloudPlanBridge;
      /** This computer's page, and My Cloud's own page once it is the person's home: the window onto My Cloud. */
      home?: import("../../electron/home-window.mjs").HomeBridge;
      desktopNotices?: import("../../electron/desktop-prefs.mjs").DesktopNoticesBridge;
      desktopNotifications?: import("../../electron/desktop-notifications.mjs").DesktopNotificationsBridge;
      /** This computer's own page only: the account's full name, for a first run's profile (system-name.mjs). */
      desktopProfile?: { systemName(): Promise<string | null> };
      desktopAnalytics?: import("../../electron/desktop-prefs.mjs").DesktopAnalyticsBridge;
      desktopLanguage?: import("../../electron/desktop-prefs.mjs").DesktopLanguageBridge;
      /** This computer's page and My Cloud's own page: the one-time "Get MausBot updates?" answer. */
      updatesConsent?: import("../../electron/updates-consent.mjs").UpdatesConsentBridge;
      companyBackups?: {
        state(): Promise<CompanyBackupState>;
        list(): Promise<{ backups: CompanyBackupEntry[]; usedBytes: number; limits: { ownerQuotaBytes: number; retainedSnapshots: number } }>;
        create(input: { clientState: import("../../shared/workspace-backup").WorkspaceBackupClientState }): Promise<CompanyBackupEntry>;
        configureSchedule?(input: { enabled: false } | { enabled: true; confirmation: "BACK UP THIS WORKSPACE DAILY" }): Promise<CompanyBackupState>;
        prepareRestore(input: { id: string; password?: string }): Promise<{ id: string; summary: import("../../shared/workspace-backup").WorkspaceBackupSummary }>;
        restore(input: { id: string; confirmation: "REPLACE" }): Promise<{ restoreId: string }>;
        delete(input: { id: string; confirmation: "DELETE" }): Promise<unknown>;
        cancel(): Promise<void>;
        onState(callback: (state: CompanyBackupState) => void): () => void;
      };
      /** The window's own rail of places: its page at /rail (a sheet of its own covers the window while open; the skin of
       * the page beside it comes from main), and the button on the page beside it that hides and shows it. */
      rail?: import("../../electron/chrome-rail.mjs").ChromeRailBridge;
      workspaces?: {
        /** The current origin's in-memory snapshot. Reading requires a server-confirmed key and content digest. */
        warm?: (action: "validator" | "read" | "save" | "drop", key?: string, value?: string) => Promise<string | null>;
        /** `color`: a saved server's colour name (its owner chose it while setting the Cloud up); `home`: this window's
         * home is this Cloud, so there is nothing to switch to; `localPath`: a local workspace's folder, absent for This
         * computer's own; `profile`: this computer's page is a profile of its own (This Mac), by its id, and
         * `profileName` its own name when it has one (a workspace added from ＋). */
        state: () => Promise<{ local: boolean; name: string; origin?: string; color?: string; home?: boolean; role?: string; localPath?: string; profile?: string; profileName?: string }>;
        /** The native server menu; resolves when it closes. `from: "howto"`: the Show me how tip opened it. */
        menu: (options?: { from?: "howto" }) => Promise<void>;
        /** Back to This computer, from a saved server's sign-in page: only from the person's click. Absent on an older app. */
        thisComputer?: () => Promise<unknown>;
        /** One plain line for the next page: a team this person is no longer in (served once), or, while it runs, that the
         * clean workspace or a profile (`profile`) of this computer's own isn't where the Cloud's bots are. */
        line?: () => Promise<{ kind: "left"; name: string } | { kind: "clean"; saved?: boolean } | { kind: "profile"; name?: string } | null>;
        /** The rail's circles, for this app's page and a hosted Cloud's only (empty elsewhere, and with fewer than two
         * places). Absent on an older app. */
        places?: () => Promise<import("../../electron/cloud-rail.mjs").RailState>;
        /** Opens a circle main listed, by its id, through main's own switch: only from the person's click. */
        /** Nothing for a place of the account in use; for another account's, how its switch went. */
        open?: (id: string) => Promise<import("../../electron/cloud-account.mjs").RailOpenResult | undefined>;
        /** ＋'s fixed choices: buy a Cloud (this computer's own sheet), connect to a server (`link`: the sheet's link or
         * address, `code` the pairing code typed apart; without `link`, the clipboard's), or type its address. With `code`
         * (even empty) it resolves with the outcome; without, false when the person cancels Connect. */
        add?: (choice: "cloud" | "link" | "address", link?: string, code?: string) => Promise<import("../../electron/server-probe.mjs").ConnectOutcome | boolean | void>;
        /** Finds the MausBot server at what the Connect sheet holds, without connecting. Absent on an older app. */
        probe?: (address: string, code?: string) => Promise<import("../../electron/server-probe.mjs").ServerProbe>;
      tailscalePeers?: () => Promise<{
        tailnet: { name: string | null; magicDnsSuffix: string | null } | null;
        peers: Array<{ id: string; hostName: string; dnsName: string | null; tailnet: string | null; addresses: string[]; os: string | null; online: boolean; active: boolean }>;
      }>;
        /** The colour of the place this page is (This computer's too), and whether it can be changed here. Absent on an
         * older app. */
        look?: () => Promise<import("../../electron/place-look.mjs").PlaceLook | null>;
        /** That place's colour, from the person's click: one of the six swatches, or null for none. */
        color?: (swatch: import("../../electron/cloud-list.mjs").CloudSwatch | null) => Promise<{ outcome: import("../../electron/place-look.mjs").PlaceColorOutcome; look: import("../../electron/place-look.mjs").PlaceLook | null }>;
        /** The colour of a place the window's rail lists, by its circle's id, from the person's click on the rail's own
         * page (refused on any other page). */
        recolor?: (id: string, swatch: import("../../electron/cloud-list.mjs").CloudSwatch | null) => Promise<{ outcome: import("../../electron/place-look.mjs").PlaceColorOutcome; look: import("../../electron/place-look.mjs").PlaceLook | null }>;
        /** Remove from list: a Cloud the window's rail lists as `removable`, by its circle's id, once the person said yes on
         * the rail's own page (refused on any other page). Absent on an older app. */
        remove?: (id: string) => Promise<{ outcome: import("../../electron/cloud-account.mjs").CloudRemoveOutcome }>;
        /** Rename: a server the window's rail lists with `renames`, by its circle's id, under a name kept on this computer
         * only. Absent on an older app. */
        rename?: (id: string, name: string) => Promise<{ outcome: "saved" | "name" | "failed" | "unsupported" }>;
        /** Make a server of the person's own, which the rail lists with `makeHome`, their bots' home: the move starts. */
        makeHome?: (id: string) => Promise<{ started: true }>;
        /** The ids of the servers main offers Make … my home for now (none once a move is done). Absent on an older app. */
        homeOffers?: () => Promise<string[]>;
        /** How many places Settings can switch between; never their names. */
        settingsPlaces?: () => Promise<number>;
        /** Main's menu of the person's places at the pointer: the one chosen opens, with Settings on `page`. */
        settingsMenu?: (page: string) => Promise<void>;
        /** Show bots together (This computer and My Cloud together), from a circle's menu on the rail's own page: whether it is on now. */
        together?: (on: boolean) => Promise<boolean>;
        /** Main's word that the places or the sign-in changed: read them again. */
        onChanged?: (callback: () => void) => () => void;
        /** A workspace of this computer's own (main refuses any page but the rail's and this computer's own): a new one,
         * which main opens next; a name or colour for one the rail lists; its removal, once the person said yes. Absent on
         * an older app. */
        local?: {
          create(name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null): Promise<{ outcome: "made"; id: string } | { outcome: "name" | "taken" | "failed" }>;
          edit(id: string, changes: { name: string } | { color: import("../../electron/cloud-list.mjs").CloudSwatch | null }): Promise<{ outcome: "saved" | "name" | "taken" | "full" | "gone" }>;
          remove(id: string): Promise<{ outcome: "removed" | "gone" | "failed" }>;
        };
        /** The Server menu's New workspace on this computer: this computer's own page asks its name. */
        onNewLocal?: (callback: () => void) => () => void;
      };
      /** Buying another Cloud from the rail's ＋, on this app's page or a hosted Cloud's; absent on an older app. */
      cloudAdd?: {
        state(): Promise<import("../../electron/cloud-rail.mjs").AddCloudView>;
        /** Opens that plan's checkout in the browser, for a Cloud of this name and swatch; only from the person's click. */
        /** `source`: where the checkout started, one of the app's checkout sources (main ignores any other). */
        start(tier: string, name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null, source?: string): Promise<{ outcome: "opened" | "unsupported" | "failed" } | { outcome: "blocked"; blocked: import("../../electron/cloud-account.mjs").CloudAddBlock }>;
        reopen(): Promise<boolean>;
        copyLink(): Promise<boolean>;
        /** Opens the Cloud just bought, once it is ready. */
        open(): Promise<void>;
        interest(): Promise<void>;
        /** The sheet is open on this page (main then says "ready" here, not with a notification). */
        sheet(open: boolean): Promise<void>;
        /** A new organization on the Team plan this account pays for, of this name and swatch: no checkout; only from the person's click. */
        organization?(name: string, color: import("../../electron/cloud-list.mjs").CloudSwatch | null): Promise<{ outcome: "added" | "taken" | "unsupported" | "failed" }
          | { outcome: "blocked"; blocked: import("../../electron/cloud-list.mjs").OrganizationBlock }>;
      };
      /** Saved servers and the active one (desktop Server menu). Present on
       * the local server's UI; a remote server's page sees a reduced bridge. */
      environments?: {
        state: () => Promise<{
          localOrigin: string;
          remote: boolean;
          /** Named local environments exist only in a packaged build. */
          packaged: boolean;
          activeId: string;
          environments: Array<{
            id: string;
            kind?: "local" | "remote";
            name: string;
            origin?: string;
            dataDir?: string;
            missing?: boolean;
            /** One of the six Cloud colours (environments.cjs ENTRY_COLORS). */
            color?: string;
            /** The person's own My Cloud. */
            home?: boolean;
            /** Another Cloud of the person's own, as the verified session lists it. */
            cloud?: { id: string; role: string };
            /** A server this app set up over ssh: its origin is this computer's end of the tunnel to it. */
            ssh?: { target: string; sshPort?: number; remotePort: number; localPort: number; folder: string };
          }>;
        }>;
        /** Local targets answer {ok, error?} (error strings are an open set); remote ones answer nothing. */
        switch: (id: string) => Promise<{ ok: boolean; error?: string } | void>;
        /** A new bot in that saved place (a server saved by hand, or My Cloud): it opens, and its page makes the bot. Absent
         * on an older app. `{ place }`: a server of the one list, which this page makes the bot on itself and opens in
         * place (src/lib/place-chat.ts makePlaceBot); nothing opened. */
        newBotThere?: (id: string) => Promise<boolean | { place: string }>;
        addFromLink: (link: string, name?: string) => Promise<boolean | void>;
        /** Register a named local environment; an omitted dataDir lands beside the app's own. */
        create: (name: string, dataDir?: string) => Promise<{ ok: boolean; error?: string; state: unknown }>;
        /** Native folder chooser for the create form; { ok: false } on cancel. */
        pickDir: () => Promise<{ ok: boolean; path?: string }>;
        /** {ok:false} when main refused (active local, failed folder delete); a
         * cancelled remote confirm and remote success answer nothing. */
        forget: (id: string, purge?: boolean) => Promise<{ ok: boolean; error?: string } | void>;
        /** `panel` "copy": that server's Copy this computer here panel; otherwise its Computer access. */
        onOpenSettings?: (callback: (computerId?: string | null) => void) => () => void;
        /** How each server saved by hand is doing (checks start on the first ask). Absent on an older app. */
        status?: () => Promise<import("../../electron/server-status.mjs").ServerStatus[]>;
        /** Look again now: one server (Try now, after Pair again), or every one with a passing problem. */
        retry?: (id?: string) => Promise<void>;
        /** Main's word that a server's status changed: read status() again. */
        onStatus?: (callback: () => void) => () => void;
      };
      /** Local main-window only. Hosted renderers cannot grant themselves access. */
      computerSharing?: {
        state(id: string): Promise<DesktopComputerSharing>;
        chooseFolder(): Promise<DesktopSharedFolder | null>;
        save(id: string, grant: Pick<DesktopComputerSharing, "folders" | "terminal" | "computer">): Promise<DesktopComputerSharing | null>;
        revoke(id: string): Promise<DesktopComputerSharing>;
        /** This computer's own record of what that server's bots did here, newest first. */
        activity(id: string): Promise<DesktopLendingActivity[]>;
        /** Each saved server of the person's own (this desktop is its admin) and how lending to it is. */
        servers?(): Promise<Array<{ id: string; enabled: boolean; connected: boolean; paused: boolean }>>;
        /** Asks in main's own popup, then lends that server of the person's own the apps on the screen; null on Not now. */
        allow?(id: string): Promise<DesktopComputerSharing | null>;
        /** Every Cloud and server of the person's own stops using this computer until resume(), as the icon's menu does. */
        pause?(): Promise<void>;
        resume?(): Promise<void>;
      };
      /** The one switch for lending this computer to a server of the person's own (electron/server-lending.mjs). On this
       * app's own page `id` names the saved server; on a server's own page it is that server, whatever `id` says. */
      lendComputer?: {
        state(id: string | null): Promise<DesktopLendView>;
        set(id: string | null, on: boolean): Promise<DesktopLendView>;
        /** macOS: asks for Accessibility and Screen Recording, the one step the system itself requires. */
        allowScreen(id: string | null): Promise<DesktopLendView>;
        /** For a place the Cloud rules lend to: every Cloud and server stops, and Resume (a server's page asks first). */
        pause?(id: string | null): Promise<DesktopLendView>;
        resume?(id: string | null): Promise<DesktopLendView>;
        /** Opens This computer's Settings with that server's folders and terminal, once it is lent; false when it isn't. */
        choose?(id: string | null): Promise<boolean>;
        /** The add form's switch (this app's own page only): lend to the server about to be paired at `address` if it
         * turns out to be the person's own. */
        wish?(address: string, on: boolean): Promise<boolean>;
      };
      confirm(message: string): Promise<boolean>;
      getCapabilities(): Promise<DesktopCapabilities>;
      onCapabilitiesChanged(cb: (capabilities: DesktopCapabilities) => void): () => void;
      remoteClient?: {
        active: boolean;
        state(): Promise<DesktopRemoteClientState>;
        pair(endpoint: string, code: string): Promise<DesktopRemoteClientState>;
        disconnect(): Promise<DesktopRemoteClientState>;
      };
      /** Keep this computer awake for scheduled routines; absent on remote
       * server pages and in older desktop builds. */
      routines?: {
        wakeState(): Promise<DesktopRoutineWake>;
        keepAwake(enabled: boolean): Promise<DesktopRoutineWake>;
      };
      companionAccount?: {
        state(): Promise<CompanionAccountState>;
        requestCode(email: string): Promise<CompanionAccountState>;
        verifyCode(email: string, code: string): Promise<CompanionAccountState>;
        retry(): Promise<CompanionAccountState>;
        /** Create or repair this computer's HTTPS address because a person
         * is pairing now. Absent in older desktop builds. */
        prepare?(): Promise<CompanionAccountState>;
        signOut(): Promise<CompanionAccountState>;
      };
      /** Local-shell-only bridge for trusted approval-mode transitions. It is
       * absent on remote server pages and in older desktop builds. */
      approvals?: {
        setMode(
          botId: string,
          mode: import("../../shared/approval-mode").ApprovalMode,
          options?: { acknowledgeLocalAuto?: boolean; threadId?: string; threadOnly?: boolean; allThreads?: boolean;
            refreshPermissions?: boolean;
            modelSelection?: import("../state/store").ModelSelection; updateBotDefault?: boolean },
        ): Promise<import("../state/store").Bot>;
      };
      localControl: {
        status(): Promise<LinuxLocalControlStatus>;
        enable(): Promise<LinuxLocalControlStatus>;
        disable(): Promise<LinuxLocalControlStatus>;
        retry(): Promise<LinuxLocalControlStatus>;
        permissionPrompts?(): Promise<{ disabled: boolean }>;
        setPermissionPromptsDisabled?(disabled: boolean): Promise<{ disabled: boolean }>;
      };
      /** Arms one user-initiated display capture request from this frame. */
      beginScreenPreviewIntent(): boolean;
      screenFrame(): Promise<string | null>;
      androidDevice?: {
        status(): Promise<AndroidDeviceStatus>;
        frame(serial: string): Promise<{ serial: string; dataUrl: string }>;
        input(serial: string, payload: AndroidDeviceInput): Promise<void>;
      };
      roomSpeech?: {
        /** This app speaks on the person's own My Cloud with no emailed approval. Absent on an older app, which can't. */
        ownCloud?: true;
        begin(key: string, room: string, thread: string, direct?: boolean, meetingId?: string): Promise<boolean>;
        listen(key: string, endpointMs: number): Promise<boolean>;
        pause(key: string): Promise<boolean>;
        stop(key: string): Promise<boolean>;
        subscribe(key: string, report: (status: "sent" | "busy" | "address" | "ended", reason?: string) => void): () => void;
      };
      meetingAccess?(): Promise<"mic" | "speech" | "dictation" | "ready" | null>;
      /** Calls supply endpointMs. Default Mac meetings can also use measured quiet.
       * Decisions retain the full pause. Manual dictation omits both settings.
       * `talkOver`: one session for the whole meeting, which also hears the person while a bot's voice plays
       * (`playing`). It ends with `no-echo-cancel` where this Mac cannot take that voice out of the microphone, and with
       * `audio-changed` when the sound device changed under it. */
      speechStart(options?: { endpointMs?: number; meetingNames?: string[]; meetingPause?: "conversation" | "decision"; talkOver?: boolean; playing?: boolean }): Promise<void>;
      /** Tells a `talkOver` session whether a bot's voice is playing; false when no such session is on. */
      speechTurn?(turn: { playing: boolean; meetingPause?: "conversation" | "decision" }): Promise<boolean>;
      speechStop(): Promise<void>;
      /** Finish capture and emit the recognizer's final transcript. */
      speechFinish?(): Promise<void>;
      /** This computer's page only: Settings → General's talk shortcut. */
      talkShortcut?: import("../../electron/talk-shortcut.mjs").TalkShortcutBridge;
      /** The Mac app's Show and tell switch on the local page or the owner's My Cloud. */
      pointAndAsk?: import("../../shared/point-and-ask").PointAndAskBridge;
      /** A call holds the microphone, so the talk shortcut waits. */
      callActive?(active: boolean): Promise<void>;
      onSpeechTranscript(
        /** A `talkOver` session sends `voice`: true when someone is heard over a bot's voice (`sustained` once they go on
         * after it is held), false when that ended without words. */
        cb: (line: { partial?: boolean; text?: string; error?: string; voice?: boolean; sustained?: boolean }) => void,
      ): () => void;
      onSpeechEnd(cb: (info: { code: number | null; reason?: string; message?: string }) => void): () => void;
      /** Absolute path of a dropped File ("" when the drag carried no
       * file on disk). Absent in older builds of the shell. */
      getPathForFile?(file: File): string;
      /** {mic} TCC status: granted|denied|not-determined|unknown. Screen
       * status is deliberately absent — macOS 15+ caches it per-process,
       * so it lies for the whole session after a grant. `pageMic`: whether
       * this app lets the asking page use the microphone (this computer's
       * page always; a server's page only on the person's own Cloud).
       * Absent in older builds of the shell. */
      permStatus(): Promise<{ mic: string; pageMic?: "allowed" | "refused" }>;
      /** Triggers the macOS microphone prompt; resolves true when granted. */
      permRequestMic(): Promise<boolean>;
      /** Opens System Settings on a privacy pane: mic|screen|speech|accessibility. */
      permOpenSettings(pane: "mic" | "dictation" | "screen" | "speech" | "accessibility"): Promise<void>;
      /** Relaunch the local desktop app through its normal shutdown cleanup. */
      relaunch?(): Promise<boolean>;
      /** Copies an engine install command and opens a blank terminal. False
       * when no terminal could be launched; the clipboard still has it. */
      openInstallTerminal?(command: string): Promise<boolean>;
      /** Writes plain text to the system clipboard; false on failure. Absent on older builds. */
      copyText?(text: string): Promise<boolean>;
      /** Opens an http(s) link in the user's default browser. */
      openExternal?(url: string): Promise<boolean>;
      /** Recolor the native window chrome for a skin; absent on older builds. */
      applySkin?(skin: string): Promise<boolean>;
      /** The window's own frame, this desktop's choice (Settings → Appearance). Absent on an older app. */
      windowFrame?: {
        state(): Promise<import("../../electron/desktop-prefs.mjs").WindowFrameState>;
        /** From the person's click on another server's page. */
        set(on: boolean): Promise<import("../../electron/desktop-prefs.mjs").WindowFrameState>;
      };
      /** The renderer-drawn Windows/Linux CSD caption buttons; absent in the browser. */
      windowControls?: {
        minimize(): Promise<boolean>;
        toggleMaximize(): Promise<boolean>;
        close(): Promise<boolean>;
        state(): Promise<{ maximized: boolean; focused?: boolean }>;
        onMaximizedChanged(cb: (maximized: boolean) => void): () => void;
        onFocusedChanged?(cb: (focused: boolean) => void): () => void;
      };
      /** Receives a GitHub package URL opened through openmausbot://install. */
      onPackageInstall?(cb: (url: string) => void): () => void;
      /** Receives a chat link (openmausbot://thread/… or openmausbot://bot/…)
       * opened from outside the app. */
      onChatLink?(cb: (link: string) => void): () => void;
      /** A saved app in a window of its own, on the server this window shows; true once it is open. `openChat` brings
       * the main window to a chat link (openmausbot://thread/…) from an app's own window. */
      localApps?: {
        openWindow(id: string): Promise<boolean>;
        openChat(link: string): Promise<boolean>;
      };
      /** The desktop shell's app-menu Preferences… item was activated; open
       * app Settings. Every server's page in the window receives it, and the
       * bridge is absent in the browser. "cloud" is the
       * openmausbot://cloud link (Settings → OMB Cloud, opened by the link). */
      onOpenAppSettings?(cb: (section?: "organization" | "cloud" | "cloud-settings" | "cloud-add" | "cloud-add-howto" | "phone" | import("../state/store").SettingsPageId) => void): () => void;
      /** Updates the native Dock/taskbar unread indicator. */
      setUnreadCount?(count: number): void;
      /** Opens a live desktop as a sandboxed window owned by OpenMausBot. */
      desktopViewer?: {
        open(url: string, title: string, contextId: string): Promise<boolean>;
        /** Closes the live-desktop window, but only when it belongs to this bot. */
        close(contextId: string): Promise<boolean>;
        /** The current viewer state, for a panel to initialize from on mount. */
        currentState(): Promise<{ open: boolean; contextId: string | null }>;
        onState(cb: (state: { open: boolean; contextId: string | null }) => void): () => void;
      };
      /** Two Local VM viewers embedded in one app window. URLs are accepted
       * only by main-process validation and never return over this bridge. */
      desktopWorkspace?: {
        open(input: {
          contextId: string;
          url: string;
          title: string;
          bounds: DesktopWorkspaceBounds;
        }): Promise<DesktopWorkspaceState>;
        layout(items: Array<{
          contextId: string;
          bounds: DesktopWorkspaceBounds;
          visible: boolean;
        }>): Promise<boolean>;
        setInteractive(contextId: string | null): Promise<boolean>;
        close(contextId?: string): Promise<boolean>;
        onState(cb: (state: DesktopWorkspaceState) => void): () => void;
      };
      /** A bot's browser as a native view over its Browser panel (browserEngine.surface "pane"). The main process asks
       * the server which browser the bot's panel shows; the page never names one. */
      browserPane?: {
        show(input: { botId: string; threadId: string | null; profile: string | null; bounds: DesktopWorkspaceBounds | null; visible: boolean }): Promise<{ shown: boolean }>;
        /** The person takes the tab the panel shows from the bot (`held`), or hands it back; the bot may only read a
         * held tab. Every hold ends when the window closes. */
        hold(input: { botId: string; threadId: string | null; held: boolean }): Promise<{ held: boolean }>;
      };
      /** A site's sign-in from the person's own browsers into a bot's browser, which the person starts. Counts and a
       * reason code come back, never a cookie. `offer` says whether a site can be imported for a bot (Google never). */
      browserCookies?: {
        sources(): Promise<BrowserCookieSource[]>;
        offer(input: { botId: string; threadId: string | null; site: string }): Promise<{ offered: boolean; reason?: string }>;
        import(input: { botId: string; threadId: string | null; site: string; source: string; profile: string }): Promise<BrowserCookieImportResult>;
      };
      /** Native folder picker; resolves null when the user cancels. */
      pickFolder?(current?: string): Promise<string | null>;
      /** Picks one local skill folder and returns bounded file contents, or null on cancel. */
      pickSkillFolder?(): Promise<import("../../shared/skill-import").PickedSkillFolder | null>;
      /** Writes the redacted diagnostics report to a user-chosen file;
       * resolves the path, or null when cancelled. */
      exportDiagnostics?(): Promise<string | null>;
      /** Asks where to save a bot-created file (inside ~/.openmausbot), copies
       * it there and reveals it. Resolves the chosen path, or null if the
       * user cancelled the dialog. */
      saveFile?(filePath: string): Promise<string | null>;
      /** Desktop only: opens HTML this page already showed in the default browser, from a temp copy main writes. */
      openHtmlInBrowser?(source: string, name: string): Promise<unknown>;
      /** Points this computer's file manager at a file a bot linked outside
       * its workspace, without opening or reading it. Local app only. */
      revealInFolder?(filePath: string): Promise<"shown" | "missing" | "invalid">;
      /** Opens a folder (never a file) in Finder or Explorer; "not-folder" means keep the page's own handling. */
      openFolder?(folderPath: string): Promise<"opened" | "not-folder" | "missing" | "invalid" | "failed">;
      /** Opens this app's logs folder in Explorer or Finder and says where it is. */
      openLogsFolder?(): Promise<{ folder: string; opened: boolean; error?: string }>;
      /** This app's own login item, which opens the window. `available`: false in a build that cannot add one. */
      openAtLogin?: { state(): Promise<{ available: boolean; on: boolean }>; set(on: boolean): Promise<{ available: boolean; on: boolean }> };
      /** Use this computer as an always-on home (this computer's own page only). Absent on an older app. */
      alwaysOnHome?: { state(): Promise<AlwaysOnHomeState>; set(on: boolean): Promise<AlwaysOnHomeState> };
      /** Saved keys this launch could not read (this app's own page only). `reset` asks the person, moves the unreadable
       * file aside and restarts; it resolves "cancelled" when they say no, "quitting" (doing nothing) when the app began
       * to quit while they decided, "failed" (after telling them) when the file could not be moved, and "readable"
       * (doing nothing) when the keys could be read. */
      credentialStore?: { unreadable(): Promise<boolean>; reset(): Promise<"reset" | "cancelled" | "quitting" | "failed" | "readable"> };
      /** Save a provider credential through Electron's OS-backed store. */
      setCredential?(
        name: "openaiApiKey" | "anthropicApiKey" | "openrouterApiKey" | "mistralApiKey" | "minimaxApiKey" | "cerebrasApiKey" | "groqApiKey" | "greenferenceApiKey" | "modelgoApiKey" | "metaApiKey" | "deepseekApiKey" | "openaiCompatApiKey" | "composioApiKey" | "xaiApiKey" | "boxToken" | "opencodeGoApiKey" | "ttsKey" | "fishAudioKey" | "geminiTtsKey" | "cartesiaTtsKey" | "jevApiKey" | "openrouterDeciderKey" | "workersAiToken" | "customDeciderKey" | "openaiImageApiKey" | "customImageApiKey" | "openaiLiveKey" | "tregApiKey" | "postizApiKey" | "hindsightApiKey" | "geminiImageApiKey",
        value: string,
        options?: { everyClaudeBot?: false },
      ): Promise<ConfigStatus>;
      /** In-app auto-update (packaged app only; dormant in dev). Updates
       * download by themselves. On this computer's page and the person's own
       * Cloud page; any other server's page gets no state. onState fires
       * with the current state, then on transitions. */
      updater?: {
        check(): Promise<void>;
        /** apply the download: quit-and-install, or copy the command and open
         * a terminal. On a server's page, only from the person's click. */
        install(): Promise<void>;
        /** The person saw the line that the app updated itself: it is not shown again. */
        seen?(): Promise<void>;
        /** Settings → Updates: whether the app fetches and installs updates by itself. Answers the new state. */
        setAutomatic?(on: boolean): Promise<UpdaterState>;
        onState(cb: (s: UpdaterState) => void): () => void;
      };
      /** Update all on Settings → Devices, this computer's own page only (electron/update-all.mjs). `survey(fresh)`: each
       * saved server's own answer, `fresh` skipping its hour-long cache. `start` takes saved-server ids; main finds their
       * addresses and targets itself. Absent in older desktop builds and on any other page. */
      updateAll?: {
        survey(fresh?: boolean): Promise<import("../../electron/update-all-run.mjs").UpdateAllSurvey>;
        /** `engines`: the saved servers' ids whose engines update first, and "here" for this computer's. */
        start(ids: string[], withApp: boolean, engines?: string[]): Promise<import("../../electron/update-all-run.mjs").UpdateAllView>;
        retry(id: string): Promise<import("../../electron/update-all-run.mjs").UpdateAllView>;
        onState(cb: (view: import("../../electron/update-all-run.mjs").UpdateAllView) => void): () => void;
      };
      /** MausBot, the Chrome extension, signing in through this app, this computer's own page only: `connect(id, code)`
       * allows waiting request `id` once `code` is the one MausBot shows (the server checks it; a few wrong ones deny it),
       * with grants main gathers from the saved places. Absent in older desktop builds and on any other page. */
      extensionLogin?: {
        connect(id: string, code: string): Promise<{ ok: true } | { ok: false; reason: "gone" | "failed" | "wrong-code"; left?: number }>;
      };
      /** Add a server over ssh (electron/server-install.mjs), this computer's own page only: the Host names in the
       * person's ssh config, the install's progress, and the tunnels to servers set up this way, by saved-entry id.
       * Absent in older desktop builds and on any other page. */
      serverInstall?: {
        hosts(): Promise<import("../../shared/server-setup.ts").SshHost[]>;
        start(input: import("../../shared/server-setup.ts").InstallInput): Promise<import("../../shared/server-setup.ts").InstallView>;
        cancel(): Promise<import("../../shared/server-setup.ts").InstallView>;
        reconnect(id: string): Promise<boolean>;
        uninstall(id: string, removeData?: boolean): Promise<{ ok: true } | { ok: false; problem: string }>;
        onState(cb: (view: import("../../shared/server-setup.ts").InstallView) => void): () => void;
        onTunnels(cb: (view: Record<string, import("../../shared/server-setup.ts").TunnelState>) => void): () => void;
      };
      /** Saved apps as launchers on this computer (electron/app-install/), this computer's own page only: a bundle in
       * ~/Applications/MausBot Apps (macOS), a Start menu shortcut (Windows), a desktop entry (Linux), each opening
       * openmausbot://app/<id>?window=1 (the app in its own window). Installing again replaces the launcher; a new name
       * replaces the old one. Absent in older desktop builds and on any other page. */
      appInstall?: {
        install(input: { id: string; name: string; iconPng?: Uint8Array; desktopShortcut?: boolean }): Promise<
          | { ok: true; app: { id: string; name: string; path: string | null; desktop?: boolean } }
          | { ok: false; reason: "unavailable" | "invalid-id" | "taken" | "failed" }>;
        uninstall(id: string): Promise<{ ok: true; removed: boolean; left?: string[] } | { ok: false; reason: "invalid-id" }>;
        /** An installed app's icon on the Desktop too (a copy of its launcher); it never makes a missing Desktop folder.
         * Absent in older desktop builds. */
        addToDesktop?(id: string): Promise<
          | { ok: true; app: { id: string; name: string; path: string | null; desktop: boolean } }
          | { ok: false; reason: "unavailable" | "invalid-id" | "not-installed" | "no-desktop" | "taken" | "failed" }>;
        /** Removes only that Desktop item; the launcher stays. Absent in older desktop builds. */
        removeFromDesktop?(id: string): Promise<{ ok: true; removed: boolean; left?: string[] } | { ok: false; reason: "invalid-id" }>;
        /** `desktop`: its icon is on the Desktop too (absent in older desktop builds). */
        list(): Promise<{ available: boolean; apps: Array<{ id: string; name: string; path: string | null; desktop?: boolean }> }>;
        /** `ids`: every saved app's id; launchers of any other app are removed. Absent in older desktop builds. */
        cleanup?(ids: string[]): Promise<string[]>;
      };
      /** On a server's page from the Server menu: asks for this app's own update, from the person's click. The page
       * learns only what was done; the app asks in its own dialog before it restarts. Absent in older desktop builds. */
      appUpdate?: {
        request(): Promise<AppUpdateAnswer>;
      };
    };
  }
}

export interface LinuxLocalControlStatus {
  enabled: boolean;
  status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
  reasonCode?: string;
  message?: string;
  driverPath?: string;
  driverVersion?: string;
  driverSource?: "bundled" | "environment" | "user-local" | "path" | "system-package";
  session?: "x11" | "wayland" | "headless" | "unknown";
  compositor?: "gnome-mutter" | "hyprland";
  warnings?: Array<{ label: string; status: string; message: string; detail?: string }>;
}

/** What asking for this app's update from a server's page did (electron/updater.mjs `updateForServerPage`). */
export type AppUpdateAnswer = "installing" | "later" | "downloading" | "current" | "failed" | "unavailable";

export interface UpdaterState {
  status:
    | "idle"
    | "checking"
    | "downloading"
    /** downloaded bytes are being staged by the native macOS updater */
    | "preparing"
    | "downloaded"
    | "installing"
    /** the command is on the clipboard; the user finishes in a terminal */
    | "handed-off"
    | "error";
  version?: string;
  /** the release's notes as published (HTML or Markdown), when the feed has them */
  releaseNotes?: string;
  percent?: number;
  message?: string;
  /** `message` as a code the window words in its own language; absent when main has only the updater's own words */
  messageCode?: "tls" | "integrity" | "disk" | "permission" | "busy" | "feed" | "network" | "prepareTimeout" | "slowRestart" | "unavailable";
  /** Fixed native.update.* wording beside its English fallback, including elevated-install details. */
  messageKey?: string;
  messageParams?: Record<string, string>;
  /** native work may still be running; recovery requires an app restart */
  retryable?: boolean;
  /**
   * How the download gets applied. "restart" quits and installs in place (an
   * Ubuntu .deb asks for the password once, installs and reopens);
   * "handoff" copies the install command and opens a terminal so the user
   * can finish — rpm/pacman builds, and a .deb where no password prompt
   * can be shown, use this.
   */
  installMode?: "restart" | "handoff";
  /** hand-off only: the install command, already on the clipboard */
  command?: string;
  /** hand-off only: whether a terminal was opened to paste it into */
  terminalOpened?: boolean;
  /** downloaded only: the app installs it by itself the next time the person is away and nothing is running */
  installsByItself?: boolean;
  /** the version the app updated itself to while the person was away, until they have seen it said */
  updated?: string;
  /** false once the person turned automatic updates off: nothing is checked, downloaded or installed until they ask */
  automatic?: boolean;
}

export interface CompanionAccountState {
  available: boolean;
  status: "signed-out" | "connecting" | "ready" | "error";
  email?: string;
  endpoint?: string;
  message?: string;
  /** When the refusal in `message` ends (ms since the epoch); both are gone once it has passed. */
  retryAt?: number;
  /** The HTTPS address was given back after 30 days with no paired phone
   * seen. Opening the phone page calls prepare(), which brings it back. */
  paused?: boolean;
  /** The secure address was ended for old phone apps: a phone that has not used the encrypted connection must be
   * updated and paired again. */
  tunnelRetired?: boolean;
  /** What failed, as one fixed word for the connection diagnosis. Absent on older builds. */
  problem?: "unconfigured" | "unreachable" | "sign_in" | "busy" | "limit" | "update" | "address" | "failed";
}

export type AndroidUsbDevice = {
  serial: string;
  state: string;
  connection: "usb" | "network";
  model: string;
  product?: string;
  transportId?: string;
};

export type AndroidDeviceStatus = {
  available: boolean;
  reasonCode?: "adb-unavailable" | "adb-failed";
  message?: string;
  devices: AndroidUsbDevice[];
};

export type AndroidDeviceInput =
  | { type: "tap"; x: number; y: number; width: number; height: number }
  | {
      type: "swipe";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs: number;
      width: number;
      height: number;
    }
  | { type: "key"; key: string; width?: number; height?: number }
  | { type: "text"; text: string; width?: number; height?: number };
