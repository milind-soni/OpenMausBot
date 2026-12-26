import { useEffect, useRef } from "react";

import { rememberNoticeSeen } from "@/lib/announcement-history";
import { CLOUD_SETUP_HIDDEN, CLOUD_WELCOME_DONE } from "@/lib/cloud-setup";
import { saveWelcomeHints } from "@/lib/cloud-welcome";
import { myDefaultBot, useViewerEmail } from "@/lib/default-bot";
import { ADPLUG_CARD_NOTICE, HINDSIGHT_CARD_NOTICE, MODELGO_CARD_NOTICE, noticeSeen, TEAM_NEWS_NOTICE, TEAMS_NOTICE, WHATS_NEW_NOTICE } from "@/lib/notices";
import { hintSeen, setsUpCloud, type WelcomeViewer } from "@/lib/onboarding";
import { markSimpleModePromptSeen } from "@/lib/simple-mode-prompt";
import { finishTeamWelcome, useTeamWelcomeRecord } from "@/lib/team-welcome";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const NEWS = [TEAM_NEWS_NOTICE, WHATS_NEW_NOTICE, TEAMS_NOTICE, MODELGO_CARD_NOTICE, ADPLUG_CARD_NOTICE, HINDSIGHT_CARD_NOTICE] as const;
const SETUP = [CLOUD_WELCOME_DONE, CLOUD_SETUP_HIDDEN] as const;

/** A team's own layout opens on MausBot's first words, so the pages and popups that introduce the app anywhere else count
 * as seen, once each: none of them waits for the day the layout is off. */
export function TeamFirstRun({ viewer }: { viewer: WelcomeViewer | null }) {
  const { teamId, onboarding, connected, bots } = useStoreSelector((s) => ({ teamId: s.config?.team?.id ?? null, onboarding: s.config?.onboarding, connected: s.connected, bots: s.bots }), sameFields);
  const dispatch = useStoreDispatch();
  const record = useTeamWelcomeRecord(teamId);
  const maus = myDefaultBot(bots, useViewerEmail());
  const saved = useRef(new Set<string>());
  const once = (what: string, save: () => void) => { if (!saved.current.has(what)) { saved.current.add(what); save(); } };

  useEffect(markSimpleModePromptSeen, []);
  useEffect(() => {
    if (teamId && record?.welcomedAt === null) once("welcome", () => void finishTeamWelcome(teamId));
  }, [teamId, record]);
  useEffect(() => {
    if (!teamId || !record || !onboarding) return;
    const unseen = NEWS.filter((id) => !noticeSeen(onboarding, id));
    if (unseen.length) once("news", () => rememberNoticeSeen(unseen[0]!, onboarding, { team: true, saved: (config) => dispatch({ type: "configStatus", config }) }, unseen.slice(1)));
  }, [teamId, record, onboarding]);
  useEffect(() => {
    if (!connected || !onboarding || !setsUpCloud(viewer) || SETUP.every((id) => hintSeen(onboarding, id))) return;
    once("setup", () => void saveWelcomeHints(onboarding, SETUP, dispatch));
  }, [connected, onboarding, viewer]);
  useEffect(() => {
    if (viewer?.canSave && maus && !maus.welcomed) once("maus", () => dispatch({ type: "updateBot", botId: maus.id, patch: { welcomed: true } }));
  }, [viewer, maus]);
  return null;
}
