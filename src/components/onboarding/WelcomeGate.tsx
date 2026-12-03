import { useEffect, useState } from "react";
import { emailGateDone } from "@/lib/analytics";
import { clearWelcomeDraft } from "@/lib/welcome-draft";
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
  // A welcome finished elsewhere (another window, an older version's record) leaves no draft behind to resume later.
  const finished = Boolean(viewer && state.config) && !welcomeDue(state.config, {
    remoteClient, legacyDone: emailGateDone(), hosted: viewer?.hosted, canSave: viewer?.canSave, cloudHome: viewer?.cloudHome,
  });
  useEffect(() => {
    if (finished) clearWelcomeDraft();
  }, [finished]);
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
  if (!state.welcomeOpen && !due) return null;
  const fallbackId = state.fallbackId;
  const replay = state.welcomeOpen && !due;
  return (
    <WelcomeFlow
      replay={replay}
      hosted={viewer.hosted}
      onDone={(botId) => {
        setDismissed(true);
        dispatch({ type: "toggleWelcome", open: false });
        // A first run ends in the chat with the bot it chose, else its Chief; the app tour starts only from Settings.
        const target = botId ?? (replay ? null : fallbackId);
        if (target) dispatch({ type: "select", id: target });
      }}
    />
  );
}
