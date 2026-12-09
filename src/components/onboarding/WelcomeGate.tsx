import { useEffect, useState } from "react";
import { emailGateDone } from "@/lib/analytics";
import { analyticsOnboardingPassed } from "@/lib/usage-data";
import { hostedMember, welcomeDue, type WelcomeViewer } from "@/lib/onboarding";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { SharedWorkspaceHint } from "./SharedWorkspaceHint";
import { WelcomeFlow } from "./WelcomeFlow";

export { localDesktopPage, useWelcomeViewer } from "./welcome-viewer";

export function WelcomeGate({ viewer }: { viewer: WelcomeViewer | null }) {
  const state = useStoreSelector((s) => ({
    config: s.config,
    welcomeOpen: s.welcomeOpen,
    appSettingsOpen: s.appSettingsOpen,
    appSettingsSection: s.appSettingsSection,
    appSettingsCloudLink: s.appSettingsCloudLink,
    fallbackId: (s.bots.find((b) => !b.hidden && b.chiefOfStaff) ?? s.bots.find((b) => !b.hidden) ?? null)?.id ?? null,
  }), sameFields);
  const dispatch = useStoreDispatch();
  const [dismissed, setDismissed] = useState(false);
  const remoteClient = window.ogb?.remoteClient?.active === true;
  // No welcome here, or one already finished: nothing waits for its usage-data question.
  const passed = Boolean(viewer && state.config) && (hostedMember(viewer!) || !welcomeDue(state.config, {
    remoteClient, legacyDone: emailGateDone(), hosted: viewer!.hosted, canSave: viewer!.canSave, cloudHome: viewer!.cloudHome }));
  useEffect(() => { if (passed) analyticsOnboardingPassed(); }, [passed]);
  if (!viewer) return null;
  if (hostedMember(viewer)) {
    return remoteClient ? null : (
      <SharedWorkspaceHint
        replay={state.welcomeOpen}
        onClose={() => {
          if (state.welcomeOpen) dispatch({ type: "toggleWelcome", open: false });
        }}
      />
    );
  }
  const due =
    !dismissed &&
    welcomeDue(state.config, {
      remoteClient,
      legacyDone: emailGateDone(),
      hosted: viewer.hosted,
      canSave: viewer.canSave,
      cloudHome: viewer.cloudHome,
    });
  if (state.appSettingsOpen && (["desktopWorkspaces", "organization"].includes(state.appSettingsSection) ||
    (state.appSettingsSection === "cloudAccount" && state.appSettingsCloudLink > 0))) return null;
  if (!due) return null;
  const fallbackId = state.fallbackId;
  return (
    <WelcomeFlow
      hosted={viewer.hosted}
      onDone={(botId) => {
        setDismissed(true);
        // A first run ends in the chat with its MausBot, else its Chief; the app tour starts only from Settings.
        const target = botId ?? fallbackId;
        if (target) dispatch({ type: "select", id: target });
      }}
    />
  );
}
