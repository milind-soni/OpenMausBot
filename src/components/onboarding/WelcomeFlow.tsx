import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { setEmailGateDone, track } from "@/lib/analytics";
import { offTheGrid, settleAnalyticsChoice, usageDataForcedBy, usageDataOn } from "@/lib/usage-data";
import { saveUsageData } from "@/lib/privacy-switches";
import { firstReplyPending } from "@/lib/corner-popup";
import { chiefFor, createChiefPatch, meetsMausBot, myDefaultBot, stageIntro, useViewerEmail } from "@/lib/default-bot";
import { skipWhatsNew } from "@/lib/notices";
import { firstRunPatch, GOAL_DEFERRED, GOAL_FINISHED, hintSeenPatch, markWelcomeFinished, showWelcome } from "@/lib/onboarding";
import type { ConfigStatus } from "@/state/config-status";
import { api, type InstanceInfo } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { aiReadyForChat, FirstAiScreen } from "./FirstAiScreen";
import { GoalPicker } from "./GoalPicker";
import { localDesktopPage } from "./welcome-viewer";

/** A genuine first run on this computer's own page names the person after its account, where their profile has none
 * (never on a Cloud, a Team Cloud or a remote page). The name stays theirs to change in Settings. */
async function nameFromComputer(config: ConfigStatus | null, done: (config: ConfigStatus) => void): Promise<void> {
  const bridge = window.ogb;
  if (!config || config.onboarding?.completedAt || config.profile?.name?.trim() || config.cloudHome || config.team) return;
  if (!localDesktopPage() || bridge?.remoteClient?.active) return;
  const name = await bridge?.desktopProfile?.systemName().catch(() => null);
  if (!name) return;
  try {
    done(await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ profile: { name } }), signal: AbortSignal.timeout(10_000) }));
  } catch {
  }
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab and Shift+Tab stay inside `root`, the way a modal dialog keeps them. */
function trapTab(event: ReactKeyboardEvent<HTMLElement>, root: HTMLElement | null): void {
  if (event.key !== "Tab" || !root) return;
  const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
  if (!focusable.length) return;
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export function WelcomeFlow({ onDone, embedded = false, hosted = false, deferred = false }: {
  onDone: (botId: string | null) => void;
  deferred?: boolean;
  embedded?: boolean;
  hosted?: boolean;
}) {
  const state = useStoreSelector((s) => ({
    bots: s.bots, instances: s.instances, config: s.config, hydrated: s.hydrated === true, firstReply: firstReplyPending(s),
  }), sameFields);
  const dispatch = useStoreDispatch();
  const viewer = useViewerEmail();
  const root = useRef<HTMLDivElement>(null);
  const finishing = useRef(false);
  const [screen, setScreen] = useState<"chat" | "connect" | "goals" | null>(null);
  const [provider, setProvider] = useState<InstanceInfo | null>(null);
  const sawConnect = useRef(false);
  const fresh = deferred || (!hosted && !state.config?.onboarding?.completedAt && state.firstReply !== false
    && meetsMausBot(state.bots, myDefaultBot(state.bots, viewer)));
  // Ticked, unless this page or the server already turned it off: showing the welcome again never undoes an opt-out.
  const [usageData, setUsageData] = useState(() => usageDataOn());
  const settled = state.hydrated && viewer !== undefined && (hosted || state.instances.length > 0);
  if (settled && screen === null) {
    const ready = state.instances.find(aiReadyForChat);
    if (deferred && ready) {
      setProvider(ready);
      setScreen("goals");
    } else {
      setScreen(hosted || (ready && !fresh) ? "chat" : "connect");
    }
  }

  // A Cloud sheet opened over the welcome never switches the window away from it (CloudAddDialog).
  useEffect(() => (embedded ? undefined : showWelcome()), [embedded]);
  useEffect(() => {
    if (!embedded && !hosted) void nameFromComputer(state.config, (config) => dispatch({ type: "configStatus", config }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (screen === "connect") {
      sawConnect.current = true;
      track("onboarding_step", { step: "meet", replay: false });
    }
  }, [screen]);

  const finish = useCallback((reason: "completed" | "skipped", room?: string) => {
    if (finishing.current || !settled) return;
    finishing.current = true;
    if (deferred) {
      const patch = hintSeenPatch(state.config?.onboarding, GOAL_FINISHED);
      if (patch) void api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify(patch), timeoutMs: 10_000 })
        .then((config) => dispatch({ type: "configStatus", config }), () => {});
      onDone(room ?? myDefaultBot(state.bots, viewer)?.id ?? null);
      return;
    }
    // Every way out keeps an answer: the box's where it was shown, else the choice so far.
    if (sawConnect.current && !usageDataForcedBy() && !offTheGrid()) void saveUsageData(usageData, true).then((config) => { if (config) dispatch({ type: "configStatus", config }); }, () => {});
    else settleAnalyticsChoice();
    track("onboarding_completed", { reason, at: sawConnect.current ? "meet" : "chat", replay: false });
    setEmailGateDone("submitted");
    if (!embedded) markWelcomeFinished();
    const maus = myDefaultBot(state.bots, viewer);
    const meets = !hosted && meetsMausBot(state.bots, maus);
    if (maus && meets) {
      dispatch({ type: "updateBot", botId: maus.id, patch: createChiefPatch(maus, chiefFor(state.bots, maus)) });
      if (!room) stageIntro(maus.id);
    }
    onDone(room ?? (maus && meets ? maus.id : null));
    // Someone new (no welcome finished before, no reply yet) has no What's new to catch up on.
    const newcomer = !state.config?.onboarding?.completedAt && state.firstReply !== false;
    const hints = newcomer ? skipWhatsNew() : [];
    if (fresh && reason === "skipped" && !state.instances.some(aiReadyForChat)) hints.push(GOAL_DEFERRED);
    const patch = firstRunPatch(state.config?.onboarding, new Date(), hints);
    void api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify(patch), signal: AbortSignal.timeout(10_000) })
      .then((config) => dispatch({ type: "configStatus", config }), () => {});
  }, [settled, deferred, fresh, usageData, embedded, hosted, state.bots, state.config, state.firstReply, state.instances, viewer, dispatch, onDone]);

  useEffect(() => {
    if (screen === "chat") finish("completed");
  }, [screen, finish]);
  useEffect(() => {
    if (screen === "connect" || screen === "goals") {
      root.current?.scrollTo?.(0, 0);
      root.current?.focus({ preventScroll: true });
    }
  }, [screen]);
  const connected = useCallback((instance: InstanceInfo) => {
    if (!fresh) return finish("completed");
    setProvider(instance);
    setScreen("goals");
  }, [fresh, finish]);
  const later = useCallback(() => finish("skipped"), [finish]);

  // Escape sets up later; Enter on the screen itself presses its first sign-in.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (screen === "goals") {
      if (event.key === "Escape") root.current?.querySelector<HTMLButtonElement>("[data-goal-skip]")?.click();
      trapTab(event, root.current);
      return;
    }
    if (screen !== "connect") return;
    if (event.key === "Escape") {
      event.preventDefault();
      later();
      return;
    }
    if (event.key === "Enter" && event.target === root.current) {
      event.preventDefault();
      root.current.querySelector<HTMLButtonElement>("[data-primary]:not([disabled])")?.click();
      return;
    }
    trapTab(event, root.current);
  };

  const dialog = screen === "connect" || screen === "goals";
  return (
    <div
      ref={root}
      role={dialog ? "dialog" : undefined}
      aria-modal={dialog ? true : undefined}
      aria-labelledby={dialog ? "welcome-title" : undefined}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-welcome={screen ?? "waiting"}
      className={embedded ? "relative h-full w-full overflow-y-auto bg-app outline-none" : "welcome-screen fixed inset-0 z-50 overflow-y-auto bg-app outline-none"}
    >
      {screen === "goals" && provider && <GoalPicker instance={provider} onStarted={(id) => finish("completed", id)} onSkip={() => finish("completed")} />}
      {screen === "connect" && <FirstAiScreen onConnected={connected} onLater={later} usageData={usageDataForcedBy() || offTheGrid() ? null : usageData} onUsageData={setUsageData} />}
    </div>
  );
}
